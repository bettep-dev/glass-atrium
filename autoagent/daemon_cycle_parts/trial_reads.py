"""Reads of one open trial's own record: the crossings its latest recorded look carries, the
binding the manifest ingest reads it by, and its pre-registered canary text. Each answers from the
trial and the rows handed in; a value that cannot be read is one WARN line and None. No PG access,
no file I/O and no clock read lives here.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Mapping

from daemon_cycle_parts.canary_text import _get_foreign_text_sha256
from daemon_cycle_parts.manifest_records import TrialBinding
from daemon_cycle_parts.stage_log import _warn_shadow, _warn_trial
from daemon_cycle_parts.trial_records import TrialCanary


def _get_carried_crossings(canary: TrialCanary, recorded: Mapping[int, dict]) -> list[int] | None:
    """The reference members crossed at or before the latest recorded look, as its row holds
    them; no look recorded → none; None (WARN) when that row holds no readable set."""
    if not recorded:
        return []
    latest = max(recorded)
    count = recorded[latest].get("redelegation")
    crossed = count.get("crossed") if isinstance(count, dict) else None
    if isinstance(crossed, list) and all(type(member) is int for member in crossed):
        return crossed
    _warn_shadow(
        f"trial {canary.key}: look {latest}'s row holds no readable crossings",
        "no re-delegation crossing at this look",
    )
    return None


def _get_stage_binding(trial: TrialCanary) -> TrialBinding:
    """The open trial as the ingest's rule reads it: its canary hash when a text, its commit
    instant, no start instant — the stage files no row."""
    canary = trial.payload.get("canary") if isinstance(trial.payload, dict) else None
    text_sha256 = canary.get("text_sha256") if isinstance(canary, dict) else None
    return TrialBinding(
        trial.agent,
        trial.key,
        trial.pattern_id,
        text_sha256 if isinstance(text_sha256, str) else None,
        trial.recorded_at,
        None,
    )


def _get_trial_canary_text(trial: TrialCanary) -> str | None:
    """The pre-registered text when its sha256 is the pre-registered hash; else WARN, None."""
    canary = trial.payload.get("canary") if isinstance(trial.payload, dict) else None
    text = canary.get("text") if isinstance(canary, dict) else None
    if not isinstance(canary, dict) or not isinstance(text, str):
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s pre-registration carries no canary text",
            "no canary file written",
        )
        return None
    expected = canary.get("text_sha256")
    # surrogatepass: a text no UTF-8 encodes hashes apart from every pre-registered hash
    actual = _get_foreign_text_sha256(text)
    if actual != expected:
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s canary text hashes to {actual}, not the "
            f"pre-registered {expected}",
            "no canary file written",
        )
        return None
    return text
