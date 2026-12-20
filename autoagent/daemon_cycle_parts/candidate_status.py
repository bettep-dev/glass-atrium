"""The status a candidate is stored under: the routing of a failed pre-verify (left pending on
an infra failure, rejected on a real verdict), the terminal status of a rejected candidate keyed on
its rationale, the terminalization of an auto candidate bound to no live pre-registration, and the
leading run of genuine quality rejects that covers one pattern label.

daemon_cycle.py imports every name here. Stdlib and sibling parts only, so it
imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from daemon_cycle_parts.cycle_records import FloorTerminalization
from daemon_cycle_parts.cycle_verdicts import _is_non_adjudication_reject
from daemon_cycle_parts.failure_classes import (
    _BELOW_FLOOR_REJECT_REASON,
    _NON_ADJUDICATION_CLASSES,
    classify_failure_rationale,
)
from daemon_cycle_parts.pattern_labels import _covers_pattern_label
from daemon_cycle_parts.pre_verify_text import is_infra_pre_verify_status


def route_failed_pre_verify(
    classification: str, verify_status: str
) -> tuple[str, str, str]:
    """Route a non-safety, pre-verify-FAILED body-auto candidate to its persisted state.

    Returns ``(classification, approval_tier, status_value)``. Two structurally
    distinct pre-verify failures:
      - INFRA non-adjudication (``is_infra_pre_verify_status`` — verifier timeout
        / CLI-missing / non-zero exit): the candidate was never adjudicated →
        leave it ``pending`` (classification unchanged) so it is re-verified next
        cycle and the consecutive_reject kill streak is NOT advanced by an outage.
        approval_tier='' + pre_verify_passed=False keep it off the auto-apply
        SELECT, so no unverified diff is ever applied.
      - GENUINE quality verdict (verifier ran + refused): auto-reject — persist
        ``rejected`` so the row does not fossilize at pending.
    """
    if is_infra_pre_verify_status(verify_status):
        return classification, "", "pending"
    return "reject", "", "rejected"


def get_reject_status(rationale: str) -> str:
    """Terminal status for a 'reject'-classified candidate, keyed on its rationale.

    'rejected' is reserved for a real gate verdict; a rationale the classifier
    reads as non-adjudicating (infra, quota, back-off, supersede, parked) is
    stored 'unadjudicated' — 'rejected' on a pre-label schema (N9 fragment).
    """
    if classify_failure_rationale(rationale) in _NON_ADJUDICATION_CLASSES:
        return "unadjudicated"
    return "rejected"


def resolve_floor_terminalization(
    classification: str,
    approval_tier: str,
    status_value: str,
    promotion_tier: str,
    rationale: str,
    *,
    is_bound: bool = False,
) -> FloorTerminalization:
    """Terminalize every auto candidate the cycle bound to no live pre-registration.

    Only a bound candidate is stored pending auto, in trial; its trial's graduation is
    its one apply path. Any other auto+pending candidate would sit pending forever —
    nothing applies it AND auto-tier is not a safety-queue candidate. It is rewritten
    to a terminal 'unadjudicated' row here instead — a hold is not a gate verdict, so
    it never takes 'rejected'.

    The promotion tier is a label only: it never decides the verdict
    and passes through unchanged. Only the unbound (approval_tier='auto',
    status='pending') shape is rewritten. Safety tier (approval_tier='safety') and
    already-terminal rows (rejected / snoozed) pass through unchanged — the human
    approval queue and the existing reject/back-off paths are preserved.

    Args:
        classification: JSON-side label ('body-auto' for an auto candidate).
        approval_tier: 'auto' / 'safety' / '' as resolved upstream.
        status_value: 'pending' / 'rejected' / 'snoozed' as resolved upstream.
        promotion_tier: the candidate's promotion tier label (echoed unchanged).
        rationale: the candidate's current rationale.
        is_bound: the cycle attached a live pre-registration payload to the candidate.

    Returns:
        FloorTerminalization — rewritten reject values when terminalized, else the
        inputs echoed unchanged.
    """
    if is_bound or approval_tier != "auto" or status_value != "pending":
        return FloorTerminalization(
            classification=classification,
            approval_tier=approval_tier,
            status_value=status_value,
            rationale=rationale,
            terminalized=False,
            promotion_tier=promotion_tier,
        )
    return FloorTerminalization(
        classification="reject",
        approval_tier="",
        status_value="unadjudicated",
        rationale=_BELOW_FLOOR_REJECT_REASON,
        terminalized=True,
        promotion_tier=promotion_tier,
    )


def consecutive_reject_count(
    pattern_label: str,
    proposal_rows: list[tuple[str, str, str]],
) -> int:
    """Count the leading run of genuine QUALITY rejects covering one pattern label.

    proposal_rows: (status, pattern_label, rationale) newest-first — one shared
    per-agent fetch (_fetch_proposal_history) serves every pattern in the group.

    Walk semantics (newest → oldest):
      - row whose label does not cover this pattern → looked past (no verdict);
      - 'rejected' whose rationale classifies as a NON-ADJUDICATION class
        (supersede / chronic-timeout / generic non-zero exit / quota-limit /
        budget-too-low / transient-overload / empty-or-error) → looked past:
        the candidate was never genuinely adjudicated, so it MUST NOT advance
        the kill streak (the de-conflation root-cause fix);
      - 'unadjudicated' → looked past by status, whatever its rationale;
      - 'rejected' classifying as a genuine QUALITY reject → streak += 1;
      - 'snoozed' (stale-drain, legacy back-off) / 'pending' (not yet adjudicated) /
        'reverted' (human/CLI back-out — terminal-non-resurrectable: it must
        NOT re-arm the candidate the way an accepted change does; pattern
        exclusion is owned by drop_reverted_patterns) → looked past;
      - anything else ('applied' / 'approved') → break — an accepted change
        re-arms the candidate, mirroring consecutive_timeout_count recovery.

    The non-adjudication discrimination is delegated to _is_non_adjudication_reject
    → classify_failure_rationale (the single SoT) so a future infra-rationale
    variant has exactly one place to be taught — never re-introduce a parallel
    rationale.startswith(...) test here, and never an open-coded twin of the
    shared predicate.
    """
    streak = 0
    for status, proposal_label, rationale in proposal_rows:
        if not _covers_pattern_label(pattern_label, proposal_label):
            continue
        if _is_non_adjudication_reject(status, rationale):
            continue
        if status == "rejected":
            streak += 1
            continue
        if status in ("snoozed", "pending", "reverted"):
            continue
        break
    return streak
