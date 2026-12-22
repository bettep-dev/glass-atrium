"""The texts the intake gates and the cycle's alerts stamp: the last_transition_reason of a
reject-streak, non-auto-fixable, reverted or repeat-apply park, the no-metric-key skip, and the
eval_result tokens of the all-reject, credential-outage, post-apply regression and pair re-check
loop events. Literals only: the gates that fill and write them, and the env-read thresholds the
comments here call the block above, stay in daemon_cycle.py.

daemon_cycle.py re-exports every name here but the three of the no-metric-key skip, which
gate_events.py reads. No imports, so it loads on an install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

# eval_result stamped on the alert loop event (grep-able, monitor-surfaced).
ALL_REJECT_ALERT_EVAL_RESULT = "all-reject-alert"
# eval_result stamped on the credential-outage loop event (grep-able).
AUTH_OUTAGE_EVAL_RESULT = "auth-outage"

# eval_result of the post-apply regression WARN loop event (alert_post_apply_regression)
# DETECTION-ONLY, no auto-revert → a weeks-late revert clobbers intervening user edits
# No safety-queue insert — that queue stays reserved for irreversible external effects
POST_APPLY_REGRESSION_EVAL_RESULT = "post-apply-regression"

# last_transition_reason stamped on a reject-streak snooze (grep-able audit trail).
# Structurally the repeat-apply cap, and its tail is sized the same way (see
# APPLY_CAP_REASON_TEMPLATE below): consecutive_reject_count is recomputed each
# cycle from the same _fetch_proposal_history rows, and the streak breaks ONLY on
# a covering 'applied'/'approved' row — which a parked pattern can never produce,
# because intake selects 'identified' only and a rejected row proposes nothing.
# So the streak is frozen and a manual status reset re-derives it and re-parks in
# the same cycle. The "re-arms by itself when its pair passes" clause in the
# block comment above belongs to gate (2) pair re-check, NOT to this gate.
REJECT_STREAK_REASON_TEMPLATE = (
    "reject-streak snooze: {n} consecutive rejected proposals (threshold {thr}) "
    "— NOT self re-arming: a status reset to 'identified' does not re-arm it — "
    "the streak is recomputed each cycle from this agent's proposal history and "
    "breaks only on a covering applied/approved row, which a parked pattern can "
    "never produce, so the row re-parks next run, overwriting its park time and "
    "reason. A real re-arm must first clear or scope that reject evidence; until "
    "then leave the status alone."
)
# last_transition_reason stamped on a non-auto-fixable (out-of-region MODIFY)
# terminalization (RC3). The add-only synthesis pipeline can never express a
# removal, so a proposal that MODIFIES a line outside every editable region is
# rejected by the landing-zone guard EVERY cycle — re-deriving it is wasted work
# and the generator re-selects it forever. Terminalize so intake stops selecting
# it; re-arm only after the target is wrapped in an EDITABLE region.
NON_AUTO_FIXABLE_REASON = (
    "non-auto-fixable: proposal modifies a line OUTSIDE every editable region "
    "(structural — add-only synthesis cannot express the removal) — re-arm by "
    "wrapping the target in an EDITABLE region then resetting status to 'identified'"
)
# last_transition_reason stamped on a reverted-pattern snooze: a human/CLI
# back-out of an APPLIED proposal (status 'reverted') is the strongest terminal
# verdict — regenerating from the same pattern would re-propose the exact
# change a human just backed out.
# Same tail correction and the same sizing discipline as APPLY_CAP_REASON_TEMPLATE
# below: the head is fixed here (no substitution), so the budget is simply
# LEARNING_LOG_REASON_MAX minus its length. Pinned by test_reason_tail_budget.py.
REVERTED_SNOOZE_REASON = (
    "reverted snooze: a covering applied proposal was reverted (human/CLI "
    "back-out) — pattern excluded from re-application; NOT self re-arming: a "
    "status reset to 'identified' does not re-arm it — the snooze is re-derived "
    "each cycle from the reverted proposal rows in the same history window, so "
    "the row re-parks next run, overwriting its park time and reason. A real "
    "re-arm must first clear or scope that reverted-apply evidence; until then "
    "leave the status alone."
)

# last_transition_reason stamped on a repeat-apply cap. The wording is
# load-bearing: terminal 'rejected' means STOP PROPOSING and NOTHING else. The
# targeted signal is still live (the overage counters keep recording it), so this
# row is an OPEN item awaiting a human design decision. Never restate this
# transition as resolved / fixed / closed, and never route it through the
# applied-discharge path — that would claim a resolution the evidence refutes.
# The tail is sized, not transcribed: everything through "another patch — " is
# the head the monitor's parked count and the lifecycle test key on, and the
# write path silently slices the whole reason to LEARNING_LOG_REASON_MAX, so the
# tail's budget is that ceiling minus the WIDEST formatted head (the {n}/{thr}
# substitution moves it). test_reason_tail_budget.py derives both sides and
# fails if a future edit outgrows the budget.
# The monitor reads {n} and {thr} back out of the head through "(cap {thr})", also
# from a row another reason was stamped over (suppression-causes.ts
# APPLY_CAP_RECORD_PATTERN); test_apply_cap_record_pin.py holds the two together.
APPLY_CAP_REASON_TEMPLATE = (
    "repeat-apply cap: {n} applied proposals (cap {thr}) did NOT abate the "
    "signal — STOP PROPOSING; the underlying problem is UNRESOLVED and needs a "
    "human design decision, not another patch — NOT self re-arming: a status "
    "reset to 'identified' does not re-arm it — the cap is recomputed each "
    "cycle from this agent's applied-proposal history, so the row re-parks next "
    "run, overwriting its park time and reason. A real re-arm must first clear "
    "or scope that apply evidence; until then leave the status alone."
)
# Loop-event token for the intake pair re-check's skip; the monitor's suppression board
# buckets this literal (improvement/suppression-causes.ts → SUPPRESSION_EVAL_RESULTS).
PAIR_FAIL_EVAL = "stale-pattern-skip"

# Intake eligibility is the primary metric key: a row without one is a discovery
# row (a self-reported family) that no trial can measure, so intake skips it
# every cycle with a loop event instead of generating from it. That skip is by
# design, so the cycle prints one INFO line counting those rows, carrying
# NO_METRIC_KEY_REASON (gate_events.py → _send_keyless_skip_count).
NO_METRIC_KEY_EVAL = "no-metric-key"
NO_METRIC_KEY_REASON = (
    "no metric key: a discovery row with no primary metric — skipped at intake; "
    "only a keyed pattern is eligible"
)
# A keyless row of any other family is not by design and keeps its own WARN:
# pattern_labels.py → is_discovery_family_label decides which a row is.
NO_METRIC_KEY_UNEXPECTED_REASON = (
    "no metric key on a row outside the discovery families: a keyed family's row "
    "without its key, or a family intake does not know — skipped at intake, not by design"
)
