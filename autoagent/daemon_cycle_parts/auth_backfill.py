"""The evidence side of the auth-mislabel backfill: reading the Haiku failure logs for 401
signatures, deciding whether a stored proposal row is a mislabeled auth failure, and wording
the corrected rationale. The PG read and the row update stay in daemon_cycle.py.

daemon_cycle.py re-exports every name here. Beside the stdlib and a sibling part it imports
`claude_auth_failure` from hooks/, which daemon_cycle.py puts on sys.path before it imports any
part; imported by itself, this part needs the hooks directory there. Nothing here reads a
daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

import re
import sys
from collections import defaultdict
from pathlib import Path

from claude_auth_failure import detect_auth_failure
from daemon_cycle_parts.haiku_text import redact_secrets


# The mislabel state to repair + the generic-non-zero rationale prefix that the
# pre-classifier 401 fell through to (the prefix excludes timeout/quota rows).
_MISLABELED_AUTH_HAIKU_STATUS = "skipped:empty-or-error"
_GENERIC_NONZERO_RATIONALE_PREFIX = "haiku non-zero exit"
# Post-backfill values written TOGETHER (haiku_status + rationale prefix is
# load-bearing for the kill-streak consumer; cost_guard_state flags infra fault).
_BACKFILL_AUTH_HAIKU_STATUS = "skipped:auth"
_BACKFILL_AUTH_COST_GUARD = "infra_fault"
# Haiku-failure-log header parse (see the failure-log writer's body shape:
# `cycle_date=<d> agent=<a> attempt=<n>` then `returncode=<rc> ...`).
_LOG_META_RE = re.compile(r"cycle_date=(?P<date>\S+)\s+agent=(?P<agent>\S+)\s+attempt=")
_LOG_RC_RE = re.compile(r"returncode=(?P<rc>-?\d+)")


def _parse_haiku_failure_log_meta(content: str) -> tuple[str, str, str]:
    """Extract (cycle_date, agent, returncode) from a haiku-failure log header.

    Each component is '' when unparseable. Pure, no side effects.
    """
    meta = _LOG_META_RE.search(content)
    cycle_date = meta.group("date") if meta else ""
    agent = meta.group("agent") if meta else ""
    rc_match = _LOG_RC_RE.search(content)
    returncode = rc_match.group("rc") if rc_match else ""
    return cycle_date, agent, returncode


def _collect_auth_failure_evidence(
    log_dir: Path,
) -> dict[tuple[str, str], list[tuple[Path, str]]]:
    """Map (cycle_date, agent) → matched 401 failure-log (path, returncode) list.

    ONLY logs whose body carries a 401/credential signature (`detect_auth_failure`)
    are recorded — a quota ('Limit reached') or transient (529 Overloaded) log for
    the same agent/day is correctly EXCLUDED, so the backfill never relabels a
    non-auth failure. Uses the ACTUAL matched file paths (no '2x' glob placeholder).
    A per-file read error is logged (loud, named) and skipped — one unreadable log
    must not abort the scan.
    """
    evidence: dict[tuple[str, str], list[tuple[Path, str]]] = defaultdict(list)
    if not log_dir.is_dir():
        return {}
    for log_path in sorted(log_dir.glob("*.log")):
        try:
            content = log_path.read_text(encoding="utf-8")
        except OSError as exc:
            sys.stderr.write(
                f"[daemon-cycle] P2c: cannot read failure log {log_path.name}: "
                f"{type(exc).__name__}: {str(exc)[:160]}\n"
            )
            continue
        if not detect_auth_failure(content, ""):
            continue
        cycle_date, agent, returncode = _parse_haiku_failure_log_meta(content)
        if not cycle_date or not agent:
            continue
        evidence[(cycle_date, agent)].append((log_path, returncode))
    return dict(evidence)


def _auth_backfill_decision(
    *,
    haiku_status: str,
    rationale: str,
    cycle_date: str,
    target_agent: str,
    evidence: dict[tuple[str, str], list[tuple[Path, str]]],
) -> list[tuple[Path, str]] | None:
    """Decide whether a proposal row is an auth-mislabel backfill target.

    Returns the matched 401 log evidence when the row qualifies, else None.
    IDEMPOTENT BY CONSTRUCTION: a row already carrying the post-backfill
    haiku_status ('skipped:auth') fails the mislabel gate, so a second pass is a
    no-op. Strict, conservative gating — ALL must hold:
      - currently the GENERIC-non-zero MISLABEL state (haiku_status ==
        'skipped:empty-or-error' AND rationale starts with 'haiku non-zero exit'
        — the branch that swallowed the 401; excludes timeout/quota rationales), AND
      - per-row 401 log evidence exists for this exact (cycle_date, agent).
    """
    if haiku_status != _MISLABELED_AUTH_HAIKU_STATUS:
        return None
    if not rationale.startswith(_GENERIC_NONZERO_RATIONALE_PREFIX):
        return None
    return evidence.get((cycle_date, target_agent))


def _build_auth_backfill_rationale(evidence_paths: list[tuple[Path, str]]) -> str:
    """Construct the post-backfill rationale (auth-prefixed, redacted).

    MUST start with 'haiku auth failure' so `classify_failure_rationale` maps the
    row to FAILURE_CLASS_AUTH (the prefix is load-bearing for the kill-streak
    consumer). The matched 401-log basenames are cited for provenance; the whole
    string is run through `redact_secrets` defensively (a 401 stream can echo a
    token).
    """
    returncode = next((rc for _, rc in evidence_paths if rc), "")
    rc_suffix = f" (returncode={returncode})" if returncode else ""
    names = ", ".join(p.name for p, _ in evidence_paths) or "n/a"
    rationale = (
        f"haiku auth failure (401/credential){rc_suffix}; backfilled (P2c) from "
        f"per-row 401 log evidence: {names}"
    )
    return redact_secrets(rationale)
