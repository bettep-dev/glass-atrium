"""How a cycle's patterns fold into one proposal per agent: the per-agent groups in first-appearance
order under the agent cap, and the pattern label a consolidated proposal is stored under. Patterns
in, groups or a label out: the gates that drop patterns and the loop that spends a group stay in
daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from daemon_cycle_parts.cycle_records import UNLIMITED_AGENTS
from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.pattern_labels import _remap_display_label


def _group_patterns_by_agent(
    patterns: list[Pattern],
    *,
    agent_cap: int,
) -> list[tuple[str, list[Pattern]]]:
    """Group patterns by .agent → list of (agent, [patterns]), agent cap applied.

    Group order = each agent's first-appearance order (input is freq DESC, so the
    highest-frequency agent comes first — high-freq priority when agent_cap < passing
    agents). Within-group pattern order also preserves the input (freq DESC).

    Args:
        patterns: the power check's passing patterns (freq DESC).
        agent_cap: max passing agents to process (UNLIMITED_AGENTS = unlimited).

    Returns:
        list of (agent, patterns) tuples — at most agent_cap.
    """
    grouped: dict[str, list[Pattern]] = {}
    order: list[str] = []
    for p in patterns:
        if p.agent not in grouped:
            grouped[p.agent] = []
            order.append(p.agent)
        grouped[p.agent].append(p)
    capped = order if agent_cap >= UNLIMITED_AGENTS else order[:agent_cap]
    return [(agent, grouped[agent]) for agent in capped]


def _consolidated_pattern_label(agent: str, patterns: list[Pattern]) -> str:
    """Compute the consolidated proposal's pattern_label (schema/dedup/monitor compatible).

    - single pattern → that pattern's label as-is (preserve the simple case).
    - multiple patterns → "<agent> multi-signal consolidation (<distinct label join>)".
      distinct labels preserve input order (freq DESC), dedup, joined by ' / '.
      Truncated at 200 chars (PG column + monitor display protection).

    pattern_label is part of the dedup key (cycle_date, pattern_label,
    target_file), so one proposal per agent per cycle → key stable.
    """
    if not patterns:
        return f"{agent} multi-signal consolidation"
    # _remap_display_label is the SOLE display/persist mutation (D1): the persisted
    # pattern_label carries the accurate SOFT label when the pattern-1 FAIL literal
    # (EN+KO) is present, while Pattern.label itself stays FAIL for the anti-fossil
    # gates. Dedup keys on the RAW label so two FAIL-literal patterns collapse before
    # the single remap.
    if len(patterns) == 1:
        return _remap_display_label(patterns[0].label)
    seen: set[str] = set()
    distinct: list[str] = []
    for p in patterns:
        if p.label not in seen:
            seen.add(p.label)
            distinct.append(_remap_display_label(p.label))
    joined = " / ".join(distinct)
    label = f"{agent} multi-signal consolidation ({joined})"
    return label[:200]
