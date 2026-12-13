"""Which proposals belong to the turn-budget family: the signature core a pattern label carries,
the site patterns a target file or a diff header path matches, and the two-leg match over them.
Text in, the matching leg out: reading and attaching the injected turn-budget text stays in
daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re

from daemon_cycle_parts.diff_text import _get_diff_header_paths


# LABEL leg. Membership is containment against the STABLE pattern_signature core,
# never the free-text label tail: learning-aggregator.py emits
# "size-est under-estimate concentration (avg overrun +N tool_uses)", so equality
# would miss every live row, and a display remap or a multi-signal "(a / b)" join
# moves the core off position 0, so startswith (the _FAIL_COUNT_LABEL_PREFIXES
# shape) would miss those. Copied verbatim from
# SIZE_EST_UNDER_LABEL there (daemon_cycle.py does not import the aggregator).
#
# BUDGET_OVERAGE_LABEL is deliberately NOT a member: it reports a different axis —
# turns spent past a budget, not a size-est under-estimate.
BUDGET_FAMILY_SIGNATURE_CORES = frozenset({"size-est under-estimate concentration"})

# SITE leg. Basename-anchored like _SAFETY_SENSITIVE_PATH_PATTERNS, matched
# against the declared target AND the paths _get_diff_header_paths reads.
#
# GLASS_ATRIUM_GLOBAL_RULES.md is deliberately absent: its Turn Budget section
# already reaches the verifier WHOLE in the C2 slot, so a row for it would attach
# these blocks to every GLOBAL_RULES patch and buy nothing.
_TURN_BUDGET_SITE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"(^|/)shared-turn-budget\.md$"),
    re.compile(r"(^|/)inject-scope-rules\.sh$"),
)


def match_turn_budget_site(target_file: str, diff: str) -> str | None:
    """Return the source of the first turn-budget site pattern the patch touches.

    The declared target AND the diff's own header paths are both inspected — a
    patch can be filed against one path and carry hunks against another.
    """
    candidates = [target_file or "", *_get_diff_header_paths(diff)]
    for candidate in candidates:
        for pat in _TURN_BUDGET_SITE_PATTERNS:
            if pat.search(candidate):
                return pat.pattern
    return None


def match_budget_family(pattern_label: str, target_file: str, diff: str) -> str | None:
    """Return the leg identifying a budget-family proposal, else ``None``.

    An OR of two legs, each covering the other's blind spot: the LABEL leg misses
    a patch editing budget text under an unrelated label, and the SITE leg misses
    a budget-family label patching an agent body.
    """
    label = pattern_label or ""
    for core in sorted(BUDGET_FAMILY_SIGNATURE_CORES):
        if core in label:
            return f"label:{core}"
    site = match_turn_budget_site(target_file, diff)
    return f"site:{site}" if site else None
