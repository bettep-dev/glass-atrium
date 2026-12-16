"""The removal evidence gate's vocabulary and its two text readings: the env name that arms live
removal and the call-time read of it, the verdict tokens, the RemovalEvidence record, the removal
set a stored diff declares, the stderr line of a refused add-only rebuild, and the gate's rule
over a target body already read. The CLI arm, which reads the target file and writes the
verdict, stays in daemon_cycle.py.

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

from daemon_cycle_parts.diff_text import (
    _anchor_in_editable_region,
    _editable_spans,
    _get_diff_lines,
)
from daemon_cycle_parts.markdown_anchor import _heading_level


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


# -- Removal evidence gate --------------------------------------------------
# The loop may only delete a line it can POINT AT. Every declared removal must
# match exactly one line of the target, that line must sit inside an editable
# region, and it must not be a protected line. Anything else — no match, several
# matches, out of region, protected — rejects the WHOLE diff: partial application
# of a replace is the failure this gate exists to design out.
#
# An addition defect is visible in the file; a removal defect is an absence
# nobody reads, on a loop that writes live bodies unattended — so every
# ambiguous input refuses rather than admits.


def _get_protected_kind(line: str) -> str | None:
    """Name the protected class of a line, or None when it is ordinary content.

    Every member here is structure the body's readers depend on: deleting one is
    not an edit but a change to what the later guards can still reason about. The
    blank member is protected because a blank line carries no identity — it can
    never be evidenced as "exactly one" anything.

    The leading `> ...` header quote block is deliberately NOT a member: every
    one of its lines sits above the body's first EDITABLE:BEGIN marker, so the
    region rule below already refuses their removal, and a `> `-prefixed member
    would over-reach onto the ordinary prose blockquotes bodies use throughout.
    """
    body = line.rstrip("\n")
    if not body.strip():
        return "blank"
    if body.strip() == "---":
        return "frontmatter-delimiter"
    if "<!-- EDITABLE:BEGIN -->" in body or "<!-- EDITABLE:END -->" in body:
        return "region-marker"
    if _heading_level(body) > 0:
        return "heading"
    return None


def verify_removal_evidence(diff_text: str, target_text: str) -> RemovalEvidence:
    """Does this diff's removal set satisfy the evidence rule?

    The declared set is derived HERE, from the stored diff about to be applied —
    never transported from the generation side. One source of truth that cannot
    desync from what lands, and it covers the majority path: a removal that never
    entered the repair path at all.
    """
    declared, removal_bearing = _get_declared_removals(diff_text)
    if not removal_bearing:
        return RemovalEvidence(True, REMOVAL_VERDICT_NO_REMOVAL, (), "")
    if not declared:
        return RemovalEvidence(
            False,
            REMOVAL_VERDICT_AMBIGUOUS,
            (),
            "diff carries removal-shaped lines but declares an empty removal set",
        )
    if not target_text:
        return RemovalEvidence(
            False, REMOVAL_VERDICT_UNREADABLE, declared, "target body empty or unreadable"
        )

    target_lines = _get_diff_lines(target_text)
    spans = _editable_spans(target_lines)
    for removed in declared:
        protected = _get_protected_kind(removed)
        if protected is not None:
            return RemovalEvidence(
                False, REMOVAL_VERDICT_PROTECTED, declared, f"{protected}: {removed[:60]}"
            )
        hits = [idx for idx, line in enumerate(target_lines, start=1) if line == removed]
        if not hits:
            return RemovalEvidence(
                False, REMOVAL_VERDICT_NO_MATCH, declared, removed[:60]
            )
        if len(hits) > 1:
            return RemovalEvidence(
                False,
                REMOVAL_VERDICT_MULTIPLE_MATCH,
                declared,
                f"{len(hits)} matches: {removed[:60]}",
            )
        if not _anchor_in_editable_region(hits[0], spans):
            return RemovalEvidence(
                False,
                REMOVAL_VERDICT_OUT_OF_REGION,
                declared,
                f"line {hits[0]}: {removed[:60]}",
            )
    return RemovalEvidence(True, REMOVAL_VERDICT_OK, declared, "")
