"""The failure classes a stored proposal rationale sorts into, the set of them the kill streak looks
past, the rationale heads a row is recognised by, and the one reading that maps a rationale onto its
class, classify_failure_rationale. The heads: the removal and oversize-diff refusals, the timeout
marker with the ceiling it records, the back-off marker, the confidence-floor hold, the supersede,
parked-pattern and generation-closed heads, and the head of a live-trial void.

daemon_cycle.py re-exports every name here. Stdlib only, so it imports on an
install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re

# Rationale prefix written by _invoke_haiku_cli on TimeoutExpired — the durable,
# queryable signal that a proposal row was a Haiku timeout. MUST stay in sync with
# BOTH emitters: the TimeoutExpired branch in _invoke_haiku_cli and the true-stall
# exhaustion rationale in _run_haiku_with_retry (single SoT for the timeout marker).
HAIKU_TIMEOUT_RATIONALE_PREFIX = "haiku timeout after"
# Every timeout emitter writes the ceiling it was measured against right after the
# prefix, so a stored row's own regime is recoverable from its text alone.
_RECORDED_CEILING_RE = re.compile(
    rf"^{re.escape(HAIKU_TIMEOUT_RATIONALE_PREFIX)}\s+(\d+)s"
)
# Rationale stamped on a back-off skip row (observable, grep-able). N filled in.
TIMEOUT_BACKOFF_RATIONALE_PREFIX = "chronic haiku-timeout back-off"
TIMEOUT_BACKOFF_RATIONALE_TEMPLATE = (
    TIMEOUT_BACKOFF_RATIONALE_PREFIX + ": {n} consecutive timeouts on this target "
    "(threshold {thr}) — generation snoozed to stop burning budget; recovers on "
    "the next non-timeout generation. Resolve the candidate or raise the timeout."
)

# Haiku failure-class de-conflation (kill-streak root-cause fix) ------------
#
# A Haiku invocation can fail two structurally distinct ways:
#   - QUALITY reject — the model produced a genuine parsed candidate
#     (parse_mode strict/fuzzy) that the pre-verify / review side REFUSED.
#     This is real adjudication → it advances the kill streak.
#   - NON-ADJUDICATION — the candidate was never genuinely adjudicated
#     (infra non-zero exit, quota cap, local budget cap, transient overload,
#     chronic timeout, empty/error output, mechanical supersede). No quality
#     verdict was ever rendered → it MUST NOT advance the kill streak.
# consecutive_reject_count historically de-conflated ONLY supersede + timeout
# by rationale.startswith(...), so structurally-identical infra rationales
# ('haiku non-zero exit {rc}', 'haiku quota limit detected', budget/transient)
# silently advanced the streak → healthy patterns terminalized on infra nights.
# classify_failure_rationale is the SINGLE SoT mapping a persisted rationale
# string → a failure class; the same taxonomy labels the in-cycle structured
# failure_class (FIX #1) so the two cannot diverge.
FAILURE_CLASS_QUALITY = "quality"            # genuine strict/fuzzy reject → advance
FAILURE_CLASS_SKIPPED = "skipped"            # empty / error / file-missing / generic non-zero
FAILURE_CLASS_QUOTA = "quota-limit"          # external usage / quota ceiling
FAILURE_CLASS_BUDGET = "budget-too-low"      # local --max-budget-usd ceiling
FAILURE_CLASS_TRANSIENT = "transient-overload"  # Overloaded / 529 / reset blip
FAILURE_CLASS_TIMEOUT = "chronic-timeout"    # Haiku call timed out
FAILURE_CLASS_SUPERSEDE = "supersede"        # mechanical cross-day supersede
FAILURE_CLASS_AUTH = "auth-failure"          # 401/credential — expired OAuth token
FAILURE_CLASS_PARKED_PATTERN = "parked-pattern"  # apply guard: covering rows all terminal
# ADJUDICATING (advances the streak, like quality) but named apart from it so an
# operator can filter the pattern rows a removal refusal terminalizes: a pattern
# whose only expressible fix needs a removal the loop cannot evidence is one the
# loop should stop regenerating.
FAILURE_CLASS_REMOVAL_REFUSAL = "removal-refusal"

# Non-adjudication classes the kill streak looks PAST. A class NOT in this set
# (notably FAILURE_CLASS_QUALITY and any unrecognized rationale) advances the
# streak — default-to-advance on unknown keeps the kill mechanism armed for
# genuine quality rejects; only a POSITIVELY-matched infra signature is skipped.
_NON_ADJUDICATION_CLASSES = frozenset(
    {
        FAILURE_CLASS_SKIPPED,
        FAILURE_CLASS_QUOTA,
        FAILURE_CLASS_BUDGET,
        FAILURE_CLASS_TRANSIENT,
        FAILURE_CLASS_TIMEOUT,
        FAILURE_CLASS_SUPERSEDE,
        # Auth/401 is INFRA — the kill streak must look PAST it so a credential
        # outage never advances the reject streak (fossilizing healthy agents
        # like dev-shell / dev-front on a credential-expired night).
        FAILURE_CLASS_AUTH,
        # A guarded reject judges the pattern's state, never the candidate diff.
        FAILURE_CLASS_PARKED_PATTERN,
    }
)
# FAILURE_CLASS_REMOVAL_REFUSAL is deliberately ABSENT from the set above — the
# refusal is evidence-based adjudication, so the streak must advance on it.

# Rationale prefix stamped on a proposal the add-only rebuild sites refused
# because its diff carried removed lines. Load-bearing: classify_failure_rationale
# prefix-matches this literal to separate a refusal row from a quality reject.
REMOVAL_REFUSAL_REASON_PREFIX = "removal-preserving refusal"

# Rationale prefix stamped on a proposal REFUSED at the storage entry because its
# diff exceeded STORED_DIFF_CHAR_LIMIT. Unlike REMOVAL_REFUSAL_REASON_PREFIX this
# literal is deliberately NOT prefix-matched by classify_failure_rationale: an
# unrecognized rationale takes that function's default-to-advance QUALITY branch,
# which is the intended disposition. The bound EQUALS DIFF_EXCERPT_CHAR_CAP, so a
# diff past it can never be handed to the verifier whole -- nothing downstream can
# adjudicate it on its own complete evidence, and regenerating the pattern that
# produced it is futile. That is the same ADJUDICATING reading that keeps
# FAILURE_CLASS_REMOVAL_REFUSAL out of _NON_ADJUDICATION_CLASSES. Stated here
# because the outcome arrives via a default: it is a considered disposition, not
# an oversight.
#
# Residual, stated rather than justified away: a LEGITIMATE patch can exceed the
# bound. Live agent bodies reach ~52 KB with EDITABLE regions near 29 KB, so "past
# the bound" is NOT synonymous with "whole-file rewrite" -- do not read the
# neighbouring DIFF_EXCERPT_CHAR_CAP note's "<= 8 KB agent body" as a claim that
# bodies are that small; it bounds the cases that cap comfortably fits. Such a
# patch is refused loudly and its pattern terminalizes. Accepted, because raising
# the storage bound above the excerpt cap reintroduces exactly the fragment the
# refusal exists to eliminate, and raising BOTH is a separate prompt-cost call.
OVERSIZE_DIFF_REFUSAL_REASON_PREFIX = "oversize-diff refusal"

# Rationale persisted on an auto candidate terminalized at generation (vs. emitted
# as auto-pending limbo). Distinct from a quality reject so the board reads true.
# Stable head of the confidence-floor reject reason. classify_failure_rationale
# prefix-matches THIS literal to map a floor-terminalized row to a
# non-adjudication class (so consecutive_reject_count looks past it) — keep the
# reason string below derived from this prefix so the two cannot drift.
_BELOW_FLOOR_REJECT_PREFIX = "deferred: below confidence floor"
_BELOW_FLOOR_REJECT_REASON = (
    f"{_BELOW_FLOOR_REJECT_PREFIX} — auto-apply closed until live trials; "
    "the promotion tier is a label only"
)


def get_recorded_timeout_ceiling(rationale: str) -> int | None:
    """Recover the ceiling a timeout row was measured against, or None."""
    match = _RECORDED_CEILING_RE.match((rationale or "").strip())
    return int(match.group(1)) if match else None

# Head of every supersede rationale. classify_failure_rationale prefix-tests
# against this name and the monitor reject-bucket route stores it as a LIKE
# marker, so a variant tail is composed ONTO the head, never substituted for it.
_SUPERSEDE_REASON = "superseded by fresher per-agent proposal"

# Head of every guarded-reject rationale of the parked-pattern apply guard.
# classify_failure_rationale prefix-tests it and the monitor reject-bucket route stores it as a
# LIKE marker — compose tails onto it.
_PARKED_PATTERN_REASON = "covering pattern parked before apply"

# Head of every stored generation-closed rationale, a writer no cycle runs any more →
# classify_failure_rationale still prefix-tests historical rows against it.
_GENERATION_CLOSED_REASON = "generation closed until live trials"


# Head of every void rationale of a live-trial decision, a won row's on an invalidated A/A start
# included; classify_failure_rationale prefix-tests against it → a stored 'rejected' row of either
# (label-absent schema) never advances the reject streak.
_TRIAL_VOID_REASON = "voided live trial, never judged"


def classify_failure_rationale(rationale: str) -> str:
    """Map a persisted proposal rationale → its failure class (the single SoT).

    The de-conflation root-cause fix: consecutive_reject_count must distinguish a
    GENUINE QUALITY reject (a strict/fuzzy candidate the review side refused) from
    a NON-ADJUDICATION failure (infra non-zero exit, quota cap, local budget cap,
    transient overload, chronic timeout, mechanical supersede). The persisted
    history row carries ONLY (status, pattern_label, rationale) — parse_mode is
    NOT a PG column — so the discriminator MUST key on the rationale text emitted
    at the Haiku failure boundary. Anchoring on the LITERAL infra prefixes (the
    f-string heads at the non-zero/quota/budget/transient/timeout branches +
    _SUPERSEDE_REASON) gives one place to teach a future infra-rationale variant.

    Default-to-advance on unknown: an unrecognized rationale is treated as a
    genuine QUALITY reject (FAILURE_CLASS_QUALITY) so the kill mechanism stays
    armed — only a POSITIVELY-matched infra signature is looked past. This is the
    over-skip guard: a true quality reject must still advance the streak.
    """
    text = (rationale or "").strip()
    if not text:
        # Empty rationale carries no quality verdict → non-adjudication.
        return FAILURE_CLASS_SKIPPED
    if text.startswith(REMOVAL_REFUSAL_REASON_PREFIX):
        # ADJUDICATING: the diff was refused on its own evidence, so the streak
        # MUST advance (a pattern the loop cannot express should stop being
        # regenerated). Named apart from quality only so the rows are filterable.
        return FAILURE_CLASS_REMOVAL_REFUSAL
    if text.startswith(_SUPERSEDE_REASON):
        return FAILURE_CLASS_SUPERSEDE
    if text.startswith(_PARKED_PATTERN_REASON):
        return FAILURE_CLASS_PARKED_PATTERN
    if text.startswith(_GENERATION_CLOSED_REASON):
        # Closed before any review side saw it — no verdict.
        return FAILURE_CLASS_SKIPPED
    if text.startswith(_TRIAL_VOID_REASON):
        # A void trial never judged the change — no verdict.
        return FAILURE_CLASS_SKIPPED
    # Back-off marker ran no Haiku call → no verdict, as a timeout.
    if text.startswith(
        (HAIKU_TIMEOUT_RATIONALE_PREFIX, TIMEOUT_BACKOFF_RATIONALE_PREFIX)
    ):
        return FAILURE_CLASS_TIMEOUT
    if text.startswith("haiku auth failure"):
        # 401/credential — INFRA, looked PAST by the kill streak (must precede
        # the generic non-zero branch so an auth failure is not mislabeled).
        return FAILURE_CLASS_AUTH
    if text.startswith("haiku non-zero exit"):
        return FAILURE_CLASS_SKIPPED
    if text.startswith("haiku quota limit detected"):
        return FAILURE_CLASS_QUOTA
    if text.startswith("local --max-budget-usd ceiling too low"):
        return FAILURE_CLASS_BUDGET
    if text.startswith("haiku transient overload"):
        return FAILURE_CLASS_TRANSIENT
    if text.startswith(_BELOW_FLOOR_REJECT_PREFIX):
        # Closed-apply terminalization (resolve_floor_terminalization) — a
        # MECHANICAL hold while auto-apply is closed, NOT a quality verdict.
        # It persists 'unadjudicated'
        # ('rejected' on a pre-label schema) — no review side adjudicated it, so it MUST NOT advance
        # the kill streak (the exact de-conflation class for a new reject variant).
        return FAILURE_CLASS_SKIPPED
    if text.startswith("claude CLI not found"):
        # CLI-missing is an infra/environment failure, not a quality verdict.
        return FAILURE_CLASS_SKIPPED
    if text.startswith("target agent file not found"):
        return FAILURE_CLASS_SKIPPED
    if text.startswith("skip_haiku=True"):
        return FAILURE_CLASS_SKIPPED
    # Unrecognized → a genuine quality reject (default-to-advance, armed).
    return FAILURE_CLASS_QUALITY
