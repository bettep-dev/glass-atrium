"""Read-only scans over a unified diff's text: its context lines, whether it rewrites lines
outside a marked region, the content lines it adds, whether a stored diff is already present in
a target's text, and the pointer-style reference lines it adds. Also the tables the git-apply
gates in daemon_cycle.py and diff_shape.py read a diff and git's answer against: the
extended-header and summary lines a plain text edit never carries, and the stderr fragments of
an unresolved header path.

daemon_cycle.py imports the names it reads. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re
from pathlib import Path

from daemon_cycle_parts.diff_text import (
    _anchor_in_editable_region,
    _editable_spans,
    _get_diff_line_kinds,
    _get_diff_lines,
    _split_fragment_lines,
)
from daemon_cycle_parts.pattern_labels import _covers_pattern_label


# A path token ending in `.md`. The char class deliberately admits glob `*` and
# `<var>` chars so a globbed / placeholder token is captured WHOLE — then excluded
# below — instead of matching only its literal prefix.
_MD_POINTER_RE = re.compile(r"[~\w.][\w./~<>*-]*\.md\b")

# An illustrative line (example / e.g. / i.e.) cites a form, not a live reference.
# NB: `e.g.` / `i.e.` end in a period (non-word char) so a trailing `\b` would
# never match after them — the word-boundary anchor rides only the word forms.
_EXAMPLE_CONTEXT_RE = re.compile(
    r"(?:\be\.g\.|\bi\.e\.|\bexamples?\b|\bfor instance\b)", re.IGNORECASE
)


def _iter_added_reference_lines(diff: str) -> list[str]:
    """Added ('+') diff lines OUTSIDE any fenced code block, diff-prefix stripped.

    Added lines are the ``_get_diff_line_kinds`` body reading, ``+++ `` included.
    A ``` fence toggles collection off: fenced content is an illustrative snippet
    (a rule QUOTE / worked example), not a live pointer. Fence state is tracked
    across context AND added lines so a fence opened on a context line still
    suppresses the added lines inside it.
    """
    out: list[str] = []
    in_fence = False
    for kind, raw_line in _get_diff_line_kinds(diff):
        if kind in ("header", "hunk"):
            continue
        marker = raw_line[:1]
        content = raw_line[1:] if marker in "+- " else raw_line
        if content.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if kind == "added":
            out.append(content)
    return out


def _diff_context_lines(diff_text: str) -> list[str]:
    """Extract context-line CONTENT (no ' ' prefix) from a unified diff body.

    Context = ' '-prefixed lines inside hunks, excluding file headers, @@ hunk
    headers, +added, -removed, and `\\ No newline` markers. These are the lines
    that MUST exist verbatim in the current file for the stored diff to still
    anchor correctly — the staleness probe.
    """
    out: list[str] = []
    for line in _get_diff_lines(diff_text):
        if line.startswith("--- ") or line.startswith("+++ "):
            continue
        if line.startswith("@@") or line.startswith("\\"):
            continue
        if line.startswith("+") or line.startswith("-"):
            continue
        if line.startswith(" "):
            out.append(line[1:])
    return out


def _diff_modifies_out_of_region(diff_text: str, target_file: Path) -> bool:
    """True iff the diff REMOVES a line that lives OUTSIDE every editable region.

    RC3 structural-reachability: a pure-add proposal (no removed lines) is
    in-region-fixable by re-anchoring, but a MODIFY (remove + replace) can only be
    expressed where the removed line actually sits. When that line is outside
    every `<!-- EDITABLE -->` region the landing-zone guard correctly rejects the
    proposal FOREVER (the dev-shell `--external-sources=true` fossil) — the
    add-only synthesis pipeline can never relocate a removal — so the pattern is
    structurally non-auto-fixable, not transiently stale.

    Conservative: returns True only when a removed line UNIQUELY matches an
    out-of-region file line. An ambiguous (multi-match), in-region, or absent
    match is NOT decisive evidence (→ False) so a re-anchorable add is never
    mis-flagged. Missing / unreadable / non-UTF-8 file → False (no evidence).
    """
    _context, _added, removed = _split_fragment_lines(diff_text)
    removed_needles = [r[1:].rstrip("\n") for r in removed if r[1:].strip()]
    if not removed_needles:
        return False  # pure add → re-anchorable, not a structural MODIFY

    if not target_file.exists():
        return False
    try:
        target_lines = _get_diff_lines(target_file.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError):
        return False

    spans = _editable_spans(target_lines)
    for needle in removed_needles:
        positions = [
            idx
            for idx, line in enumerate(target_lines, start=1)
            if line == needle
        ]
        if len(positions) != 1:
            continue  # ambiguous / absent → not decisive evidence
        if not _anchor_in_editable_region(positions[0], spans):
            return True  # a removal targets a NON-editable line → structural
    return False


# Added-line noise ignored in the already_applied check — pure whitespace adds are meaningless.
_REGEN_BLANK_ADDED_RE = re.compile(r"^\+\s*$")


def _added_content_lines(diff_text: str) -> list[str]:
    """Non-blank content lines from the stored diff's ADDED lines, '+' stripped.

    Takes the added result of `_split_fragment_lines` (prefix '+' retained) and
    keeps only meaningful added content. Pure whitespace adds are excluded as
    already_applied noise — blank adds must not sway the 'already applied' verdict.
    """
    _, added, _ = _split_fragment_lines(diff_text)
    out: list[str] = []
    for line in added:
        if _REGEN_BLANK_ADDED_RE.match(line):
            continue
        out.append(line[1:] if line.startswith("+") else line)
    return out


def _stored_diff_already_applied(diff_text: str, target_file: Path) -> bool:
    """True iff the stored diff's added content is ALREADY present in the file.

    Text present is not an apply finished: a caller asks `_has_unfinished_apply` first.
    Then the same change was applied before → re-deriving would add it again, and the row
    is to be marked applied, not fossilized at pending. Verdict:

      - 1+ added content line (whitespace excluded) exists AND
      - every added content line is present verbatim in the current file

    Edge:
      - file missing → False (not already_applied — that's the unrecoverable area)
      - 0 added content lines (pure delete/whitespace) → False (undecidable)
      - file read failure, non-UTF-8 body included → False (conservative; caller logs)
    """
    if not target_file.exists():
        return False
    added = _added_content_lines(diff_text)
    if not added:
        return False
    try:
        file_lines = {
            ln.rstrip("\n")
            for ln in _get_diff_lines(target_file.read_bytes().decode("utf-8"))
        }
    except (OSError, UnicodeDecodeError):
        return False
    return all(line.rstrip("\n") in file_lines for line in added)


def _pattern_has_out_of_region_modify(
    pattern_label: str,
    rows: list[tuple[str, str, str]],
) -> bool:
    """Whether any pending proposal COVERING the pattern is an out-of-region MODIFY.

    Walks the agent's recent pending proposals (newest-first) and returns True on
    the first one whose proposal label covers ``pattern_label`` AND whose stored diff
    REMOVES a line outside every editable region (``_diff_modifies_out_of_region``).
    A covering pure-add proposal is re-anchorable, not structural → keep scanning.
    Empty diff / target_file → skipped (no evidence).
    """
    for proposal_label, proposed_diff, target_file in rows:
        if not _covers_pattern_label(pattern_label, proposal_label):
            continue
        if not proposed_diff.strip() or not target_file.strip():
            continue
        if _diff_modifies_out_of_region(proposed_diff, Path(target_file)):
            return True
    return False


# git apply --check rc=1 stderr fragments that mean "header path did not
# resolve to a real file" (the GA-monorepo prefix-mismatch class), as opposed
# to a genuine "patch content conflicts with the on-disk file" rejection.
# Matching the apply stage's GIT_ROOT + --directory keeps these distinguishable:
# a path miss is a HARD reject (the diff can NEVER apply), whereas a content
# conflict is still a parseable diff the downstream gate may repair/rebuild.
_GIT_FILE_NOT_FOUND_RE = re.compile(
    r"no such file or directory"
    r"|does not exist in index"
    r"|new file .* depends on old contents",
    re.IGNORECASE,
)

# Git extended-header lines a single-agent-body text edit never carries. Each one
# makes `git apply` do something the textual gates below cannot see: replace a
# file wholesale from a binary blob, rename or copy another file over a target,
# create a new file, or change modes. Matched at column 0 only: inside a hunk
# every line starts with ' ', '+', '-' or '\\', so body text cannot trip it.
_FORBIDDEN_DIFF_HEADER_PREFIXES: tuple[str, ...] = (
    "GIT binary patch",
    "Binary files ",
    "literal ",
    "delta ",
    "rename from",
    "rename to",
    "rename old",
    "rename new",
    "copy from",
    "copy to",
    "new file mode",
    "deleted file mode",
    "old mode",
    "new mode",
    "similarity index",
    "dissimilarity index",
)

# `git apply --summary` lines that announce a structural change (create, delete,
# rename, copy, mode change). A plain content edit prints none.
_FORBIDDEN_SUMMARY_PREFIXES: tuple[str, ...] = (
    "create mode", "delete mode", "rename ", "copy ", "mode change",
)
