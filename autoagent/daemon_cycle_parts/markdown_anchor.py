"""Markdown heading anchors: the one ATX heading pattern, a line's heading level, the section a line
sits in, whole heading blocks of a text, and the choice of a line inside an editable region to
anchor a rebuilt diff on.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib (and sibling parts) only, so
it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re

from daemon_cycle_parts.diff_text import (
    _anchor_in_editable_region,
    _find_anchor_line,
    _gfm_table_line_set,
    _safe_reanchor_candidate,
    _splits_gfm_table,
)

# One to six `#` and then a space. daemon_cycle.py bound this name twice, first with `\s` after the
# hashes and later with a space; every reader ran after both, so the space form is the one that
# was ever in force and the one kept here.
_MD_HEADING_RE = re.compile(r"^#{1,6} ")


def _heading_level(line: str) -> int:
    """Markdown ATX heading level (1-6), or 0 when the line is not a heading."""
    if not _MD_HEADING_RE.match(line):
        return 0
    return len(line) - len(line.lstrip("#"))


def _enclosing_heading_index(target_lines: list[str], anchor_idx: int) -> int | None:
    """1-indexed line of the nearest markdown heading at or before `anchor_idx`."""
    start = min(anchor_idx, len(target_lines))
    for idx in range(start, 0, -1):
        if _MD_HEADING_RE.match(target_lines[idx - 1]):
            return idx
    return None


def _section_end_index(target_lines: list[str], heading_idx: int) -> int:
    """1-indexed line before the NEXT heading of level <= the section's, else EOF."""
    level = _heading_level(target_lines[heading_idx - 1])
    n = len(target_lines)
    for idx in range(heading_idx + 1, n + 1):
        lvl = _heading_level(target_lines[idx - 1])
        if lvl and lvl <= level:
            return idx - 1
    return n


def _intended_section_heading_anchor(
    target_lines: list[str],
    spans: list[tuple[int, int]],
    intended_anchor: int | None,
    table_lines: set[int],
) -> int | None:
    """Re-target the editable region of the section that OWNS `intended_anchor`.

    The original (out-of-region) anchor identifies the section the proposal MEANT
    to edit; the deterministic last-region fall-back instead flattened EVERY such
    proposal into the file's final editable region (the qa-code-reviewer.md RC1
    misclassify into Error Recovery). When that section exposes its own editable
    region, anchor at its FIRST safe content line so the regenerated diff lands in
    the intended section. Returns None when there is no intended anchor / no owning
    region / no safe content line — the caller then runs the last-region fall-back.
    """
    if intended_anchor is None:
        return None
    heading_idx = _enclosing_heading_index(target_lines, intended_anchor)
    if heading_idx is None:
        return None
    section_end = _section_end_index(target_lines, heading_idx)
    for begin, end in spans:  # document order: the section's own region opens first
        if heading_idx < begin <= section_end:
            for anchor in range(begin + 1, end):  # content lines, top-down
                if _safe_reanchor_candidate(anchor, target_lines, spans, table_lines):
                    return anchor
            return None  # the owning region exposes no safe content line
    return None


def _reanchor_index(
    target_lines: list[str],
    spans: list[tuple[int, int]],
    intended_anchor: int | None = None,
    table_lines: set[int] | None = None,
) -> int | None:
    """Pick a 1-indexed in-region content line safe for synthetic-diff anchoring.

    The synthetic builder (`_build_synthetic_diff_at_anchor`) emits the anchor
    line as leading context AND the FOLLOWING file line as trailing context. The
    apply-time landing-zone guard rejects a hunk (`out_of_region`) when ANY
    context line the file contains sits outside every editable region — so a
    naive re-anchor onto a region's LAST content line fails: its trailing
    context is the `<!-- EDITABLE:END -->` marker (on-disk, out-of-region).
    This is the exact reason the difflib-append fallback was empirically refused
    in review (its n=3 trailing context dragged in the END marker). A "safe"
    anchor is therefore a non-blank content line whose trailing context is also
    in-region (or blank, which the guard skips, or absent at EOF) AND whose
    insertion point does not split a GFM table block (RC1).

    Resolution order:
      1. PREFER the editable region of the section that owns `intended_anchor` so
         the regenerated diff re-targets its INTENDED section (Absolute-Rules-like)
         rather than being flattened into the file's last editable region.
      2. Fall back to the LAST region, latest content line first (mirrors
         `_build_difflib_append_diff`'s append-near-the-end placement) — TABLE-AWARE:
         a table-interior line is skipped, NEVER selected.
      3. No safe non-table in-region anchor → None: the caller falls through to a
         guard-rejected landing rather than silently splitting a table.
    """
    if table_lines is None:
        table_lines = _gfm_table_line_set(target_lines)
    heading_anchor = _intended_section_heading_anchor(
        target_lines, spans, intended_anchor, table_lines
    )
    if heading_anchor is not None:
        return heading_anchor
    for begin, end in reversed(spans):
        # Content lines are (begin+1 .. end-1) 1-indexed; prefer the latest.
        for anchor in range(end - 1, begin, -1):
            if _safe_reanchor_candidate(anchor, target_lines, spans, table_lines):
                return anchor
    return None


def _resolve_in_region_anchor(
    target_lines: list[str],
    context_lines: list[str],
    spans: list[tuple[int, int]],
) -> int | None:
    """Resolve a 1-indexed synthetic anchor constrained to an editable region.

    Shared by `_normalize_to_unified_diff` and `_rederive_diff_against_file`:
    locate the context anchor, keep it when it already sits inside an editable
    region (and does not split a GFM table), otherwise re-anchor onto a safe
    in-region, non-table content line — preferring the intended section. Returns
    None when no anchor resolves or the file exposes no editable region — the
    caller then falls through to the difflib-append fallback. The `added_lines` /
    `removed_lines` admission guards stay at the call site (they differ per site).
    """
    anchor = _find_anchor_line(target_lines, context_lines) if context_lines else None
    if anchor is None or not spans:
        return None
    # Keep an in-region anchor ONLY when its insertion point does not split a GFM
    # table; a table-interior anchor (even in-region) is re-anchored so the
    # regenerated diff never lands between two table rows (RC1).
    table_lines = _gfm_table_line_set(target_lines)
    splits_table = _splits_gfm_table(anchor, table_lines)
    if _anchor_in_editable_region(anchor, spans) and not splits_table:
        return anchor
    return _reanchor_index(
        target_lines, spans, intended_anchor=anchor, table_lines=table_lines
    )


def _split_heading_blocks(text: str) -> list[str]:
    """Split markdown into whole heading blocks — leading preamble, then one per heading."""
    blocks: list[str] = []
    current: list[str] = []
    for line in text.splitlines(keepends=True):
        if current and _MD_HEADING_RE.match(line):
            blocks.append("".join(current))
            current = []
        current.append(line)
    if current:
        blocks.append("".join(current))
    return blocks
