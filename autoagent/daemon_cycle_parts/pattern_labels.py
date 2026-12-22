"""Pattern labels for the daemon cycle: the pattern-1 signature literals and their display
labels, the maps between them, the discovery families a keyless row belongs to by design, and the
numeric-stripped match that says whether a proposal's label covers a pattern's.

daemon_cycle.py re-exports every name here but the discovery-family rule, which gate_events.py
reads. Stdlib only, so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle
global: a test's patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re


# Mirrors learning-aggregator.py _NUMERIC_RE (pattern-signature normalization).
# The proposal-history match must strip the SAME volatile numerics the aggregator
# strips when computing pattern_signature, or legacy numeric proposal labels
# ("failure rate 47%") never match their stripped signature ("failure rate "). Keep in sync;
# drift fails OPEN (missed match → no snooze).
_PATTERN_NUMERIC_RE = re.compile(
    r"\d[\d.]*%?|\d{4}-\d{2}-\d{2}|avg [\d.]+|score \d+|\d+/\d+"
)
# Pattern-1 FAIL literals — the stable pattern_signature core (G2: never remapped).
# Defined here as the single in-file source of truth so _FAIL_COUNT_LABEL_PREFIXES
# references them directly; the SOFT display labels + full decouple rationale follow
# below (kept in sync with PATTERN1_FAIL_LABEL / PATTERN1_SOFT_LABEL in
# learning-aggregator.py, which daemon_cycle.py does not import).
PATTERN1_FAIL_LABEL_EN = "repeated failure by same agent"
PATTERN1_FAIL_LABEL_KO = "동일 에이전트 반복 실패"
# Pattern-1 signature cores — current English emit + the legacy Korean rows still live
# in core.learning_log. Labels were deliberately kept verbatim through the AP-3
# multi-signal re-key (pattern_signature stability), so these prefixes match both
# pre- and post-re-key rows.
_FAIL_COUNT_LABEL_PREFIXES = (
    PATTERN1_FAIL_LABEL_EN,
    PATTERN1_FAIL_LABEL_KO,
)

# Discovery families: the signature cores the aggregator writes WITHOUT a metric key, so a
# keyless row of one of them is ineligible by design. Copied verbatim from
# learning-aggregator.py _KEYLESS_FAMILY_PREFIXES and _PATTERN6_SUFFIX (which daemon_cycle.py
# does not import); test_nonpromptable_intake_exclusion.py holds the two equal. Drift fails
# LOUD: a family missing here keeps one WARN per row.
_DISCOVERY_FAMILY_PREFIXES = (
    PATTERN1_FAIL_LABEL_EN,
    PATTERN1_FAIL_LABEL_KO,
    "high rework-request frequency (",
    "metric_pass auto-judgment needs improvement",
    "agent instruction-improvement candidate",
    "에이전트 지침 개선 후보",
    "size-est under-estimate concentration",
)
_DISCOVERY_FAMILY_SUFFIX = " type low success rate"


def is_discovery_family_label(label: str) -> bool:
    """Is this stored signature core one of the aggregator's keyless families?

    The same rule as learning-aggregator.py _is_keyless_family, over the same literals. A keyed
    family's label and a label no family owns are both False.
    """
    return label.startswith(_DISCOVERY_FAMILY_PREFIXES) or label.endswith(
        _DISCOVERY_FAMILY_SUFFIX
    )


# Pattern-1 DISPLAY label decouple (mirror of learning-aggregator.py P3a). The
# title "repeated failure by same agent" / "동일 에이전트 반복 실패" is a FACTUAL
# MISLABEL under the fleet-wide result=fail=0 regime: the trigger is keyed on a SOFT
# negative-signal OR-superset (review_flag / done_with_concerns / blocked /
# revision_count>=2), NOT result=fail. The displayed/persisted pattern_label is
# remapped to the accurate SOFT label, while the pattern_signature CORE stays the
# FAIL literal so _FAIL_COUNT_LABEL_PREFIXES startswith-matching + the accumulated
# core.learning_log rows survive (G2 — NO signature/prefix rename here).
#
# daemon_cycle.py does NOT import learning-aggregator.py, so the literals are copied
# verbatim (keep in sync with PATTERN1_FAIL_LABEL / PATTERN1_SOFT_LABEL there).
#
# The remap is UNCONDITIONAL (always SOFT), valid ONLY under the fail=0 invariant —
# has_actual_fail is unpersisted, so it cannot be recomputed at display time without
# re-reading live outcomes (that would be R3, rejected for window-SoT drift). The R2
# trigger (persist a soft/hard marker keyed on the first genuine result=fail
# pattern-1) is documented but NOT built — premature for a signal that has never
# once fired (no result=fail row among the recorded outcomes).
PATTERN1_SOFT_LABEL_EN = "recurring negative-signal concentration"
PATTERN1_SOFT_LABEL_KO = "반복적 부정 신호 집중"
# Forward DISPLAY map (FAIL literal → SOFT literal): applied to the persisted
# proposal pattern_label only. Inverse CANON map (SOFT literal → FAIL literal):
# applied to BOTH sides of _covers_pattern_label so the FAIL-anchored intake label
# (reconstructed from the stable signature, never remapped per G2) still covers the
# remapped SOFT stored proposal_label. Both maps key on the stable FAIL literals.
_DISPLAY_SOFT_MAP: dict[str, str] = {
    PATTERN1_FAIL_LABEL_EN: PATTERN1_SOFT_LABEL_EN,
    PATTERN1_FAIL_LABEL_KO: PATTERN1_SOFT_LABEL_KO,
}
_COVERS_CANON_MAP: dict[str, str] = {soft: fail for fail, soft in _DISPLAY_SOFT_MAP.items()}


def _apply_label_map(label: str, mapping: dict[str, str]) -> str:
    """Apply a literal-substring substitution map to ``label``.

    ``str.replace`` is already a no-op when the source literal is absent, so no
    pre-membership guard is needed (the guard would be dead code).
    """
    for src, dst in mapping.items():
        label = label.replace(src, dst)
    return label


def _remap_display_label(label: str) -> str:
    """Remap the pattern-1 FAIL display literal (EN+KO) to the accurate SOFT label
    in a persisted/displayed proposal label.

    Substring replace (the label may be the bare literal OR embedded in a
    multi-signal ``... (a / b)`` join). The pattern_signature core is untouched —
    the intake-side Pattern.label (signature-derived) stays FAIL (G2), so the
    anti-fossil gates keep matching on the stable prefix.
    """
    return _apply_label_map(label, _DISPLAY_SOFT_MAP)


def _canon_cover_label(label: str) -> str:
    """Canonicalize a label to its FAIL signature core (SOFT→FAIL substring replace)
    before coverage containment.

    Without this, after the display remap (T1/T2) + the data relabel (T3) the
    FAIL-anchored intake label no longer covers the now-SOFT stored proposal_label,
    so the reject-streak / non-auto-fixable gates stop terminalizing pattern-1 rows
    → systemic re-emit. Keyed on the stable FAIL literals (G2-compliant).
    """
    return _apply_label_map(label, _COVERS_CANON_MAP)


def covering_apply_count(
    pattern_label: str,
    proposal_rows: list[tuple[str, str, str]],
) -> int:
    """Count APPLIED proposals in the window whose label covers one pattern.

    proposal_rows: (status, pattern_label, rationale) newest-first — the SAME
    shared per-agent fetch consecutive_reject_count walks
    (_fetch_proposal_history), so the cap costs no extra read and needs no new
    observation channel.

    TOTAL, not consecutive, by design: the harm is the ACCUMULATION of stacked
    rules on one live agent body, and an intervening reject does not un-stack an
    already-landed one. That is also exactly what makes this gate non-redundant
    with the reject-streak gate, whose streak an 'applied' row RESETS.

    A 'reverted' row is deliberately NOT discounted here: a human back-out is
    owned by drop_reverted_patterns, which terminalizes first and outranks every
    generation-side verdict, so such a pattern never reaches this counter.
    """
    return sum(
        1
        for status, proposal_label, _rationale in proposal_rows
        if status == "applied"
        and _covers_pattern_label(pattern_label, proposal_label)
    )


def _covers_pattern_label(pattern_label: str, proposal_label: str) -> bool:
    """Numeric-stripped containment — matches legacy numeric proposal labels and
    the consolidated multi-signal label ("<agent> multi-signal consolidation (a / b)").

    Both sides are first canonicalized to the FAIL signature core (SOFT→FAIL) so the
    FAIL-anchored intake ``pattern_label`` and a remapped SOFT stored
    ``proposal_label`` still cover each other after the display decouple + data
    relabel (without it the reject-streak / non-auto-fixable gates would stop
    terminalizing pattern-1 rows → re-emit regression). G2-compliant: keyed on the
    stable FAIL literals, no signature rename.
    """
    canon_pattern = _canon_cover_label(pattern_label or "")
    needle = _PATTERN_NUMERIC_RE.sub("", canon_pattern).strip()
    if not needle:
        needle = canon_pattern.strip()
    if not needle:
        return False
    hay = _PATTERN_NUMERIC_RE.sub("", _canon_cover_label(proposal_label or ""))
    return needle in hay
