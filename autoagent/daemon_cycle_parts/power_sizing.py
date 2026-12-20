"""The intake power check's sizing and its wording: the evidence a passing pattern carries into
its live trial, the units the bound requires and whether a count reaches it, the spawn history the
check reads, the stored design effect of one A/A row and the per-agent proxies built from the
pre-split rows, the per-arm maximum at a rate, and the information-only detail line of one check.

daemon_cycle.py imports the names it calls from here. The trial engine and its
captured import failure are read through `lib_access`, and the spawn read, its availability flag
and the ledger's payload keys through `pg_access`, by attribute at call time, so a test's patch of
`daemon_cycle.lib_access.X` or `daemon_cycle.pg_access.X` reaches this part. The functions here
call each other by this module's bindings; callers that stay in daemon_cycle.py read
daemon_cycle's bindings. Nothing here reads a daemon_cycle global. Like spawn_reads.py, this
imports `_outcome_signal` from hooks/, which daemon_cycle.py puts on sys.path before it imports
any part; daemon_cycle.py imports this module after pg_access, for the reason pg_access.py gives.
"""

from __future__ import annotations

import math
import sys
from datetime import datetime
from fractions import Fraction

from _outcome_signal import (
    BASELINE,
    METRIC_EMIT_FAILURE,
    METRIC_NO_SUBAGENT_STOP,
    FloorResult,
    PairWindows,
    SpawnFacts,
    WindowCount,
)

from daemon_cycle_parts import lib_access, pg_access
from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.power_contract import POWER
from daemon_cycle_parts.signal_records import CheckedSubject, PowerInputs, PowerPass, PowerSubject
from daemon_cycle_parts.stage_log import _describe_fault, _warn_power_unchecked
from daemon_cycle_parts.trial_records import GuardrailDesignEffects, PowerCheck


def _get_power_pass(
    pattern: Pattern, checked: CheckedSubject, inputs: PowerInputs
) -> PowerPass | None:
    """The pattern's live-trial evidence when its check passed with a finite size; else None."""
    subject, check = checked
    design_effect, required = check.design_effect, check.units.required
    if check.verdict != POWER.VERDICT.PASSING or design_effect is None or required is None:
        return None
    return PowerPass(
        pattern,
        subject.floor.baseline,
        design_effect,
        required,
        inputs.spawns.get(pattern.agent, []),
        inputs.provenance_start,
        inputs.aa_start_ids.get(subject.key),
        GuardrailDesignEffects(
            inputs.design_effects.get((pattern.agent, METRIC_NO_SUBAGENT_STOP)),
            inputs.proxy_design_effects.get(pattern.agent),
        ),
    )


def _get_required_units(
    baseline: WindowCount, design_effect: float | None, guardrail_count: int
) -> float | None:
    """Both arms' units of the bound; None when the rate has no finite size or no design effect."""
    maximum = _get_maximum_sample_size(baseline.events, baseline.spawns, guardrail_count)
    if maximum is None or design_effect is None:
        return None
    return lib_access.trial_design.get_required_units(maximum, design_effect=design_effect)


def _is_bound_reached(units: int, required: float) -> bool:
    """units × horizon / window ≥ required, cross-multiplied → exact at the inclusive bound.

    The float projection (units / 28) × 84 can round below an equal bound (122 → 365.99…).
    """
    return units * lib_access.trial_design.HORIZON_DAYS >= Fraction(required) * BASELINE.MIN_COVERED.days


def _read_power_history(
    agents: list[str], windows: PairWindows
) -> tuple[datetime | None, dict[str, list[SpawnFacts]]] | None:
    """Provenance start + each agent's spawns over the pair windows; None (WARN) when unusable."""
    if lib_access._TRIAL_DESIGN_IMPORT_EXC is not None:
        cause = f"trial_design import failed: {_describe_fault(lib_access._TRIAL_DESIGN_IMPORT_EXC)}"
    elif not pg_access.HAS_PG_PATTERN_READ:
        cause = "PG pattern reads unavailable (helper import failed)"
    else:
        try:
            return pg_access._pg_read_spawn_facts(agents, windows)
        except Exception as exc:  # noqa: BLE001 — any read failure is an outage → fail closed
            cause = f"spawn history unreadable: {_describe_fault(exc)}"
    _warn_power_unchecked(cause, "every keyed intake pattern")
    return None


def _get_proxy_design_effects(rows: list[tuple[str, dict, int]]) -> dict[str, float]:
    """agent → design effect of its pre-split union-event `emit_failure` row; an unreadable row → WARN, none."""
    proxies: dict[str, float] = {}
    for agent, payload, _ in rows:
        if not isinstance(payload, dict) or payload.get("metric_key") != METRIC_EMIT_FAILURE:
            continue
        try:
            proxies[agent] = _get_stored_design_effect(payload)
        except (ArithmeticError, AttributeError, TypeError, ValueError) as exc:
            sys.stderr.write(
                f"[daemon-cycle] WARN: agent={agent}: union-event A/A row unreadable: "
                f"{_describe_fault(exc)}; no proxy line on its pre-registration\n"
            )
    return proxies


def _get_stored_design_effect(payload: dict) -> float:
    """One A/A row's value, a value below 1 read as 1; raises unless the declared keys carry a finite value.

    A near-1 estimate below 1 by noise then sizes as independent spawns, never as more power.
    """
    keys = pg_access.TRIAL_LEDGER.PAYLOAD_KEYS[pg_access.TRIAL_LEDGER.EVENT.AA_ARM_DESIGN_EFFECT]
    if set(payload) != set(keys):
        raise ValueError(f"stored keys {sorted(payload)} are not {', '.join(keys)}")
    value = float(payload["value"])
    if not math.isfinite(value):
        raise ValueError(f"stored design effect {value} is not finite")
    return max(value, 1.0)


def _get_maximum_sample_size(events: int, spawns: int, guardrail_count: int) -> int | None:
    """Per-arm trial maximum at rate events/spawns, grown to power at k guardrails; None if unsized."""
    if not 0 < events < spawns:
        return None
    rate = events / spawns
    maximum = lib_access.trial_design.get_trial_sample_size(rate)
    if maximum is None:
        return None
    return lib_access.trial_design.get_grown_sample_size(rate, maximum, guardrail_count=guardrail_count)


def _get_pattern_power_detail(
    subject: PowerSubject, check: PowerCheck, method_b: WindowCount
) -> str:
    """Information-only detail of one checked pattern: power figures, method-B baseline, label."""
    detail = _get_power_detail(subject.floor, check, method_b)
    if subject.key[1] == METRIC_EMIT_FAILURE:
        return f"{detail} ({POWER.LABEL.EMIT_FAILURE})"
    return detail


def _get_power_detail(floor: FloorResult, check: PowerCheck, method_b: WindowCount) -> str:
    baseline = floor.baseline
    units = check.units
    design_effect = check.design_effect
    if design_effect is None:
        required_label = "unknown (design effect unmeasured: no design-effect row from a passed A/A)"
    elif units.required is None:
        required_label = f"no finite size (design effect {design_effect:g})"
    else:
        required_label = f"{units.required:.0f} (design effect {design_effect:g})"
    return (
        f"floor-half baseline {baseline.events}/{baseline.spawns}, projected "
        f"{units.projected:.0f} units in {lib_access.trial_design.HORIZON_DAYS} d vs required "
        f"{required_label}; {POWER.LABEL.METHOD_B} {method_b.events}/{method_b.spawns}"
    )
