"""The generator prompt's OBSERVED LEARNING SIGNALS block: one date, frequency and label line
per signal, and under it the signal's evidence — its metric key, the confirmation rate against
the floor-half baseline, and the machine facts of the triggering spawns, newest first up to a
limit. Every value passes through `_neutralize_field` on its way into the prompt.

Split out of daemon_cycle.py, which imports the names it calls from here; the read of the
evidence stays there. Stdlib and sibling parts only at run time (the evidence types of
hooks/_outcome_signal.py are imported for type checking alone), so it imports on an install's
python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X`
reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.prompt_memory import _neutralize_field

if TYPE_CHECKING:
    from _outcome_signal import PatternEvidence, TriggeringSpawn

# Triggering spawns listed per pattern, newest first; the rest are counted.
MACHINE_FACTS_SPAWN_LIMIT = 10


def _render_signals_block(
    patterns: list[Pattern], evidence: dict[str, PatternEvidence] | None
) -> str:
    """OBSERVED LEARNING SIGNALS block — one date/frequency/label line per signal, then
    its evidence lines indented beneath it."""
    if not patterns:
        return "(no patterns flagged)"
    lines: list[str] = []
    for i, p in enumerate(patterns, start=1):
        lines.append(
            f"{i}. [{p.date}] freq={p.frequency} — {_neutralize_field(p.label)}"
        )
        lines.extend(f"   {line}" for line in _render_pattern_evidence(p, evidence))
    return "\n".join(lines)


def _render_pattern_evidence(
    pattern: Pattern, evidence: dict[str, PatternEvidence] | None
) -> list[str]:
    """Metric key, confirmation rate vs the floor-half baseline, then the triggering
    spawns' machine facts — every value through _neutralize_field (LLM01)."""
    key_line = f"metric key: {_neutralize_field(str(pattern.metric_key))}"
    found = None if evidence is None else evidence.get(pattern.metric_key or "")
    if found is None:
        return [key_line, f"evidence: {_neutralize_field('unavailable')}"]
    confirmation, baseline = found.floor.confirmation, found.floor.baseline
    confirmation_rate = _neutralize_field(
        f"{confirmation.events}/{confirmation.spawns}"
    )
    baseline_rate = _neutralize_field(f"{baseline.events}/{baseline.spawns}")
    lines = [
        key_line,
        f"confirmation rate: {confirmation_rate}"
        f" vs floor-half baseline rate: {baseline_rate}",
        "machine facts of the triggering spawns"
        " (metric events in the confirmation window): "
        f"{_neutralize_field(str(len(found.triggering)))}",
    ]
    listed = found.triggering[:MACHINE_FACTS_SPAWN_LIMIT]
    lines.extend(_render_machine_facts(spawn) for spawn in listed)
    omitted = len(found.triggering) - len(listed)
    if omitted:
        lines.append(f"more not listed: {_neutralize_field(str(omitted))}")
    return lines


def _render_machine_facts(spawn: TriggeringSpawn) -> str:
    tool_use = (
        "unrecorded" if spawn.tool_use_actual is None else str(spawn.tool_use_actual)
    )
    attribution = ",".join(spawn.attribution_sources) or "none recorded"
    return (
        f"spawn: overage_rows={_neutralize_field(str(spawn.overage_rows))}"
        f" attribution_source={_neutralize_field(attribution)}"
        f" verified_fail={_neutralize_field(str(spawn.verified_fail_rows))}"
        f" tool_use_actual={_neutralize_field(tool_use)}"
    )
