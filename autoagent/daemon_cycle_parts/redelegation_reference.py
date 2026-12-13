"""The re-delegation count's fixed wording and numbers: its stated blind spots, the labels of
its rise, the reference install's dated read with its labels, the randomization test's
constants, and the reference rows every install's window row carries. Literals only: the row
itself is built from the spawn reads in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on
an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from types import SimpleNamespace


# the re-delegation count's remaining blind spots, stated on every window row
REDELEGATION_ROW = SimpleNamespace(
    BLIND_SPOTS=(
        (
            "capture: a re-delegation later than W is not counted, and W comes from overran gaps "
            "that fan-out also feeds, so the true capture is unmeasured"
        ),
        (
            "watch: fan-out drift between the reference window and the watch enters the contrast; "
            "the reference install's watch calibration read the drift its history held, not its "
            "distribution, on period pairs whose separation is shorter than the design's — a "
            "horizon-long reference ending at the trial's start, a watch starting after the "
            "trial's run to graduation — so its no-crossing reading is a lower bound, not a pass"
        ),
        "scope: a re-delegation to another agent type, or in a new parent session, is not counted",
        (
            "unobserved: a spawn with no SubagentStop or no parent session is outside the count; "
            "the no-SubagentStop guardrail covers the first"
        ),
        "does less: a spawn that does less and is never re-delegated passes the count",
    ),
    RISE_LABELS=(
        (
            "unmeasured: no A/A writes a design-effect row for this guardrail, stated at design "
            "effect 1 and 2"
        ),
        (
            "model-based: the two-sample mean-shift formula, one-sided upward, at the trial's "
            "maximum sample"
        ),
        (
            "does not bound the randomization test's rise: the trial's test is the randomization "
            "test, and on the reference install its rise fell outside this bracket"
        ),
    ),
    # the reference install's read, shipped as a dated snapshot: both reference rows
    REFERENCE=SimpleNamespace(
        READ_DATE="2026-10-10",
        LABELS=SimpleNamespace(
            RISE=(
                "on four looks",
                "the reference install's, not the install's own",
                "measured on budget_overage trials",
                "on the calibration span's units",
                "two of five deciding agents read through look 2 only",
                "reference values only: no stop, size or power check reads them",
            ),
            STOP_SHIFT=(
                (
                    "the four-look false-stop share across the three agents read on four looks "
                    "and both assumed shapes of a win"
                ),
                (
                    "the shapes at the ends, both on one agent: 7.50 [6.38, 8.74] under a uniform "
                    "shortening of a win, 3.55 under a concentrated one"
                ),
                "the reference install's, not the install's own, and no install measures its own",
                (
                    "measured on the metric key budget_overage, so a trial on another primary key "
                    "carries these values labelled as that key's, not its own"
                ),
                (
                    "the two shapes are assumptions: which one a real win resembles has no "
                    "instrument before a live trial"
                ),
                "two of five deciding agents read through look 2 only",
                "reference values only: no stop, size or power check reads them",
            ),
        ),
    ),
    # the count's randomization test, frozen on each pre-registration
    TEST=SimpleNamespace(
        # an 11,300-member reference: look 1 admits one member, the four looks 565 — alpha 0.05 exactly
        REDRAWS=11_299,
        # a re-draw's salt is "<namespace>:<index>:" → never a decimal arm salt
        SALT_NAMESPACE="follow-up-redraw",
    ),
)


def get_reference_rows() -> dict:
    """The count's rise and the stop shift as the reference install read them, on every install."""
    return {
        "reference_rise": {
            "unit": "multiple of the margin",
            "margin_multiples": [11, 26, 36],
            "mean_count_percent": [9, 19],
            "read_date": REDELEGATION_ROW.REFERENCE.READ_DATE,
            "labels": list(REDELEGATION_ROW.REFERENCE.LABELS.RISE),
        },
        "stop_shift": {
            "unit": "percent of true wins stopped falsely",
            "metric_key": "budget_overage",
            "false_stop_percent": [3.55, 7.50],
            "above_alpha_cell_percent": 7.50,
            "above_alpha_cell_interval_percent": [6.38, 8.74],
            "read_date": REDELEGATION_ROW.REFERENCE.READ_DATE,
            "labels": list(REDELEGATION_ROW.REFERENCE.LABELS.STOP_SHIFT),
        },
    }
