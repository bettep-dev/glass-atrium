"""The normalization of a generator's diff text into a unified diff of the target file: fences
stripped, a headerless fragment anchored inside an editable region or left without a place, hunk
counts recounted, and a replace-shaped fragment that would lose its removal refused with a named line.
Raw model output may lack the file and hunk headers, and `git apply` refuses text without them.

daemon_cycle.py imports the function from here. The steps it composes live
in diff_text.py and markdown_anchor.py, the refusal line in removal_evidence.py. Nothing here
reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays
in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from pathlib import Path

from daemon_cycle_parts.diff_text import (
    _build_synthetic_diff_at_anchor,
    _build_unplaced_diff,
    _editable_spans,
    _has_unified_diff_headers,
    _recount_hunk_header,
    _split_fragment_lines,
    _strip_markdown_fences,
    _unified_diff_counts_valid,
)
from daemon_cycle_parts.markdown_anchor import _resolve_in_region_anchor
from daemon_cycle_parts.removal_evidence import _warn_removal_refusal


def _normalize_to_unified_diff(raw_diff: str, target_file: Path) -> str:
    """Convert LLM-emitted diff (possibly fenced/fragmentary) to a valid patch.

    Strategy:
      1. Strip markdown fences.
      2. Headers present → count check: validate @@ counts; repair in-place
         via `_recount_hunk_header` when they disagree with the body (the LLM
         systematically miscounts), else pass through. Never returns a diff
         with known-wrong counts, which `git apply --check` rejects with rc=128.
      3. Parse fragment → try anchor-based header synthesis.
      4. Anchor failed → the added lines without a place: a parseable patch the
         landing-zone guard refuses, never an append to another section.

    Failure mode: if `target_file` doesn't exist on disk, return the stripped
    text unchanged + a stderr WARN (preserves backwards-compat; validation
    layer will catch broken output later).
    """
    if not raw_diff.strip():
        return ""

    stripped = _strip_markdown_fences(raw_diff)

    if _has_unified_diff_headers(stripped):
        trimmed = stripped.rstrip() + "\n"
        # Presence of headers does not imply correctness — the dominant
        # corruption is wrong @@ lengths. Validate; repair in-place when the
        # stored counts disagree with the body.
        if _unified_diff_counts_valid(trimmed):
            return trimmed
        repaired = _recount_hunk_header(trimmed)
        sys.stderr.write(
            f"[daemon-cycle] normalization: repaired wrong @@ counts for "
            f"{target_file.name} — headers present but hunk lengths "
            f"disagreed with body (recomputed from line content)\n"
        )
        return repaired

    if not target_file.exists():
        sys.stderr.write(
            f"[daemon-cycle] WARN: cannot normalize diff — target missing: "
            f"{target_file.name}\n"
        )
        return stripped

    try:
        target_text = target_file.read_text(encoding="utf-8")
    except OSError as exc:
        sys.stderr.write(
            f"[daemon-cycle] WARN: cannot read target for diff normalization: "
            f"{target_file.name}: {exc}\n"
        )
        return stripped

    target_lines = target_text.splitlines(keepends=True)
    rel_name = target_file.name

    context_lines, added_lines, removed_lines = _split_fragment_lines(stripped)

    # Anchor-based synthesis path — constrained to EDITABLE regions. The
    # synthetic builder yields a guard-passing (verdict=ok) hunk when its anchor
    # lies inside an editable region, the region's last line included. A
    # uniquely-matched anchor OUTSIDE every region is RE-ANCHORED onto a safe
    # in-region content line; in a region-less file no addition has a place.
    spans = _editable_spans(target_lines)
    synthetic_anchor: int | None = None
    if added_lines and not removed_lines:
        synthetic_anchor = _resolve_in_region_anchor(
            target_lines, context_lines, spans, stripped
        )
    if synthetic_anchor is not None:
        return _build_synthetic_diff_at_anchor(
            rel_name=rel_name,
            target_lines=target_lines,
            anchor_idx=synthetic_anchor,
            context_lines=context_lines,
            added_lines=added_lines,
        )

    # Fallback: the addition without a place. A REPLACE fragment cannot go through
    # it — the builder takes added lines only, so the removal would be dropped
    # silently instead of refused by name.
    if added_lines and removed_lines:
        _warn_removal_refusal(
            site="normalization fallback",
            target_file=target_file,
            removed_count=len(removed_lines),
        )
        return ""
    return _build_unplaced_diff(
        rel_name=rel_name, line_count=len(target_lines), added_lines=added_lines
    )
