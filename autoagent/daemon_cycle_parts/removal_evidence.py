"""The removal evidence gate's vocabulary and its two text readings: the env name that arms live
removal and the call-time read of it, the verdict tokens, the RemovalEvidence record, the removal
set a stored diff declares, and the stderr line of a refused add-only rebuild. The gate itself,
which reads the target file and its editable regions, stays in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib (and sibling parts) only, so
it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global, and the one
environment read happens at call time: a test's patch of `daemon_cycle.X` and a reload of
daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import os
from pathlib import Path
import sys
from typing import NamedTuple

from daemon_cycle_parts.diff_text import _get_diff_lines


def _warn_removal_refusal(*, site: str, target_file: Path, removed_count: int) -> None:
    """Loud-fail line for a refused add-only rebuild — countable, not inferable.

    Emitted in the file's established stderr shape so a refusal shows up in the
    daemon log as its own record rather than as a missing append.
    """
    sys.stderr.write(
        f"[daemon-cycle] REMOVAL REFUSAL: {site} would rebuild "
        f"{target_file.name} from added lines only, discarding {removed_count} "
        f"removed line(s) — refusing (stored empty)\n"
    )


# Opt-in for LIVE removal. Read at CALL time, not captured as an import-time
# constant like the tuning knobs above: the apply path invokes this module per
# patch, so a call-time read lets an operator arm and disarm the capability
# without a daemon restart.
REMOVAL_LIVE_ENV = "AUTOAGENT_REMOVAL_LIVE"

REMOVAL_VERDICT_OK = "ok"
REMOVAL_VERDICT_NO_REMOVAL = "no_removal"          # nothing declared, nothing implied
REMOVAL_VERDICT_NO_MATCH = "no_match"
REMOVAL_VERDICT_MULTIPLE_MATCH = "multiple_match"
REMOVAL_VERDICT_OUT_OF_REGION = "out_of_region"
REMOVAL_VERDICT_PROTECTED = "protected"
REMOVAL_VERDICT_AMBIGUOUS = "ambiguous_removal_set"
REMOVAL_VERDICT_UNREADABLE = "unreadable"


class RemovalEvidence(NamedTuple):
    """Verdict of the evidence rule plus the removal set it was derived from."""

    ok: bool
    verdict: str
    declared: tuple[str, ...]
    detail: str


def get_removal_live() -> bool:
    """Whether LIVE removal is armed (default OFF — dry-run reports only)."""
    return os.environ.get(REMOVAL_LIVE_ENV, "").strip().lower() in {"1", "true", "yes"}


def _get_declared_removals(diff_text: str) -> tuple[tuple[str, ...], bool]:
    """Removal set declared by a stored diff, plus whether it LOOKS removal-bearing.

    Enumerated from the RAW hunk lines — every line after an `@@` header — so the
    two removals that matter most here are members: a deleted frontmatter
    delimiter (`---` → the diff line `----`) and a deleted `-- `-prefixed line
    (→ `--- `). The file header is recognised only in the pre-hunk preamble.

    The second element is the AMBIGUITY probe: a diff whose preamble carries a
    removal-shaped line while no hunk exists to declare it (a header-less
    fragment) is removal-bearing with an EMPTY declared set — unreadable intent,
    which the caller refuses rather than admits.
    """
    declared: list[str] = []
    preamble_removal = False
    in_hunk = False
    for raw in _get_diff_lines(diff_text):
        if raw.startswith("@@"):
            in_hunk = True
            continue
        if not in_hunk:
            # Pre-hunk preamble: `--- a/x` / `+++ b/x` / `diff --git` / `index`
            # are headers; anything else starting with '-' is a stray removal
            # the hunk enumeration below can never see.
            if raw.startswith(("--- ", "+++ ", "diff --git", "index ")):
                continue
            if raw.startswith("-"):
                preamble_removal = True
            continue
        if raw.startswith("diff --git"):
            in_hunk = False  # next file's preamble
            continue
        if raw.startswith("-"):
            declared.append(raw[1:])
    return tuple(declared), preamble_removal or bool(declared)
