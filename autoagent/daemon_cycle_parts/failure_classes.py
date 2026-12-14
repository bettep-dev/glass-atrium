"""The failure classes a stored proposal rationale sorts into, the set of them the kill streak looks
past, and the rationale heads a row is recognised by: the removal and oversize-diff refusals, the
timeout marker with the ceiling it records, the back-off marker and the confidence-floor hold.
Literals and one text reading: classify_failure_rationale, which maps a rationale onto a class,
stays in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on an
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
