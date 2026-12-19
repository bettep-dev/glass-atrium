"""The intake power check's contract: the verdicts one keyed pattern can get, the prefix its
census loop event carries, the statement that reads the latest design effect of a passed A/A per
agent and metric key, the labels of the two information-only readings, and the zeroed count of
every verdict that a cycle report starts from.

Split out of daemon_cycle.py, which imports both names from here; cycle_records.py reads the
zeroed count for the report's default. Stdlib only, so it imports on an install's python3 3.9.
Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the
code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from types import SimpleNamespace


POWER = SimpleNamespace(
    VERDICT=SimpleNamespace(
        PASSING="passing",
        UNDERPOWERED="underpowered",
        INSUFFICIENT_HISTORY="insufficient-history",
        DESIGN_UNMEASURED="design-unmeasured",  # no design-effect row from a passed A/A — never passing
        UNCHECKED="unchecked",  # history, ledger or stored design effect unusable — never passing
    ),
    # eval_result = prefix + verdict; the longest fills the varchar(32) column exactly
    CHECK_EVAL_PREFIX="power-check-",
    # latest design-effect row per agent and row key among A/As whose aa-result passed, with
    # its start id; the start id in the dedupe keys joins them → one join for whole-roster and
    # subset A/As alike. An invalidated start drops out in the join, before DISTINCT ON picks →
    # an older valid pass stays readable under it
    DESIGN_EFFECT_SQL=(
        "SELECT DISTINCT ON (effect.agent, effect.payload->>'metric_key') "
        "effect.agent, effect.payload, split_part(effect.dedupe_key, ':', 2)::bigint "
        "FROM core.autoagent_trial_ledger AS effect "
        "JOIN core.autoagent_trial_ledger AS aa_result "
        "ON aa_result.dedupe_key = %s::text || split_part(effect.dedupe_key, ':', 2) "
        "AND aa_result.payload->>'overall' = %s "
        "AND NOT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger AS invalidation "
        "WHERE invalidation.event = %s "
        "AND invalidation.dedupe_key = %s::text || split_part(effect.dedupe_key, ':', 2)) "
        "WHERE effect.event = %s AND effect.agent = ANY(%s) "
        "ORDER BY effect.agent, effect.payload->>'metric_key', "
        "effect.recorded_at DESC, effect.id DESC"
    ),
    LABEL=SimpleNamespace(
        # method B = the floor-half baseline over session-mapped spawns; reported, never decides
        METHOD_B="method B (session-mapped, information only)",
        # the floor-half baseline runs above the projection window's rate → a smaller bound
        EMIT_FAILURE="emit_failure baseline pass-leaning, information only",
    ),
)


def _get_power_counts() -> dict[str, int]:
    return dict.fromkeys(vars(POWER.VERDICT).values(), 0)
