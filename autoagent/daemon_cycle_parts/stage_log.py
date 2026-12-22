"""The stderr lines of the trial, shadow, A/A, manifest-binding and graduation stages: the
stage-area names, the WARN line every stage shares and its per-area forms, how a fault reads in
a line, and the lines for a decided, voided, filed or unbound trial. Lines only: the stages
that decide when to write one stay in daemon_cycle.py.

daemon_cycle.py re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from collections import defaultdict
from types import SimpleNamespace

from daemon_cycle_parts.haiku_text import flatten_log_field
from daemon_cycle_parts.manifest_records import DeliveryBinding, ManifestRow, TrialVoid
from daemon_cycle_parts.trial_records import TrialCanary


# a once-only decision write's 0 return: the key taken by another decider, or the ledger absent
_DECISION_UNLANDED = "already decided or the ledger absent"
STAGE_AREA = SimpleNamespace(
    AA="A/A harness",
    TRIAL="trial stage",
    SHADOW="shadow stage",
    BINDING="manifest binding",
    GRADUATION="graduation",
)


def _warn_stage(area: str, cause: str, scope: str) -> None:
    sys.stderr.write(f"[daemon-cycle] WARN: {area} — {cause}; {scope}\n")


def _warn_trial(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.TRIAL, cause, scope)


def _warn_shadow(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.SHADOW, cause, scope)


def _warn_aa(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.AA, cause, scope)


def _describe_fault(exc: Exception) -> str:
    return f"{type(exc).__name__}: {flatten_log_field(exc)[:160]}"


def _warn_unjudged(cause: str, span: str) -> None:
    """The one canary rule of every fault that leaves all open trials unjudged."""
    _warn_trial(
        cause,
        f"no open trial judged {span} — no canary written or renewed, a file in place left to "
        "its lease unless its unstarted void removes it",
    )


def _warn_power_unchecked(cause: str, scope: str) -> None:
    sys.stderr.write(
        f"[daemon-cycle] WARN: power check — {cause}; {scope} counts unchecked, none passing\n"
    )


def _log_decided_trial_moves(moved: list[tuple]) -> None:
    for proposal_id, status, outcome, reason in moved:
        sys.stderr.write(
            f"[daemon-cycle] INFO: trial decision step — proposal id={proposal_id} → {status} "
            f"({outcome} {reason or 'no reason'}): reviewed, frozen against a same-key push\n"
        )


def _log_invalidated_void(trial: TrialCanary, cause: str, landed: int) -> None:
    if landed == 1:
        _warn_trial(f"{cause} → voided", f"no look and no graduation ({trial.key}:decision)")
        return
    sys.stderr.write(
        f"[daemon-cycle] INFO: trial stage — {cause}: no void written ({_DECISION_UNLANDED})\n"
    )


def _log_unstarted_void(trial: TrialCanary, landed: int) -> None:
    if landed == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: trial stage — trial {trial.key} voided: {trial.agent}'s "
            f"canary never started by its stated horizon ({trial.key}:decision)\n"
        )
        return
    sys.stderr.write(
        f"[daemon-cycle] INFO: trial stage — trial {trial.key}: no unstarted void written "
        f"({_DECISION_UNLANDED})\n"
    )


def _log_trial_filing(spool: str, rows: list[ManifestRow], binding: DeliveryBinding) -> None:
    """One INFO line per trial: its rows bound, and how many are filed at its start."""
    by_trial: dict[str, list[ManifestRow]] = defaultdict(list)
    for row in rows:
        by_trial[row.agent_type].append(row)
    for agent, bound in by_trial.items():
        trial = binding.trials[agent]
        start = trial.started_at.replace(microsecond=0) if trial.started_at else None
        filed = sum(1 for row in bound if start is not None and row.started_at >= start)
        sys.stderr.write(
            f"[daemon-cycle] INFO: manifest binding — trial {trial.key}: {len(bound)} delivered "
            f"row(s) of {spool} bound, {filed} filed at its start, {len(bound) - filed} in no arm\n"
        )


def _get_void_cause(void: TrialVoid) -> str:
    label = void.text_sha256 or "(unrecorded)"
    return (
        f"{void.agent}'s canary text {label} is not the pre-registered one "
        f"({void.spool} line {void.line_offset}"
    )


def _log_trial_void(void: TrialVoid, area: str, landed: int) -> None:
    if landed == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: {area} — trial {void.key} voided: {_get_void_cause(void)}, "
            f"{void.key}:decision)\n"
        )
    else:
        sys.stderr.write(
            f"[daemon-cycle] INFO: {area} — trial {void.key}: no foreign-hash void written "
            f"({_DECISION_UNLANDED})\n"
        )


def _warn_unbound(spool: str, count: int, cause: str) -> None:
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest binding — {cause}; {count} delivered row(s) of {spool} "
        "left unbound\n"
    )
