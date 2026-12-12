"""Unified-diff text helpers for the daemon cycle: line kinds, fence stripping, hunk-header
recounts, fragment splits, synthetic and append diffs, editable spans and GFM table checks.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on
an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import difflib
import re
from typing import Literal


DiffLineKind = Literal["header", "hunk", "added", "removed", "other"]


def _get_diff_lines(diff: str, *, keepends: bool = False) -> list[str]:
    """Split a diff, or a body compared with one, at ``\\n`` alone, as ``git apply`` reads both.

    ``str.splitlines`` also breaks at FF, U+0085, U+2028 and a lone CR, which hides
    the rest of an added line from every reader. A ``\\r`` ending a line is dropped
    with the newline unless ``keepends``.
    """
    lines = [f"{line}\n" for line in (diff or "").split("\n")]
    lines[-1] = lines[-1][:-1]
    if not lines[-1]:
        lines.pop()
    if keepends:
        return lines
    return [line.removesuffix("\n").removesuffix("\r") for line in lines]


def _get_diff_line_kinds(diff: str) -> list[tuple[DiffLineKind, str]]:
    """Classify each diff line — the one body reading of the safety/count sites.

    A strict superset of ``git apply --recount`` in daemon-apply.sh: after the first
    ``@@`` every ``+``/``-`` line is body, ``+++ ``/``--- `` included, and hunk counts
    are ignored.
    A header is only a ``--- `` line directly followed by ``+++ `` before any hunk.
    """
    lines = _get_diff_lines(diff)
    kinds: list[tuple[DiffLineKind, str]] = []
    in_hunk = False
    for idx, line in enumerate(lines):
        kind: DiffLineKind = "other"
        if line.startswith("@@"):
            in_hunk = True
            kind = "hunk"
        elif not in_hunk and _is_diff_header_line(lines, idx):
            kind = "header"
        elif line.startswith("+"):
            kind = "added"
        elif line.startswith("-"):
            kind = "removed"
        kinds.append((kind, line))
    return kinds


def _is_diff_header_line(lines: list[str], idx: int) -> bool:
    line = lines[idx]
    if line.startswith("--- "):
        return idx + 1 < len(lines) and lines[idx + 1].startswith("+++ ")
    if line.startswith("+++ "):
        return idx > 0 and lines[idx - 1].startswith("--- ")
    return False


_GIT_QUOTE_ESCAPES: dict[str, int] = {
    "a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92,
}


_GIT_OCTAL_ESCAPE_RE = re.compile(r"[0-3][0-7]{2}")


def _get_diff_header_paths(diff: str) -> list[str]:
    """Return the file paths a diff's header pairs name — path extraction only, never a body reading."""
    paths: list[str] = []
    for _idx, old_text, new_text in _get_diff_header_pairs(diff):
        for text, prefix in ((old_text, "a/"), (new_text, "b/")):
            path = _get_header_path(text, prefix)
            if path:
                paths.append(path)
    return paths


def _get_diff_header_pairs(diff: str) -> list[tuple[int, str, str]]:
    """Return ``(--- line index, old path text, new path text)`` per header pair.

    Before any hunk (or after ``diff --git``) a ``--- `` line directly followed by
    ``+++ `` is a header pair; inside a hunk the pair must also be followed by ``@@``,
    because ``git apply --recount`` applies any other ``--- ``/``+++ `` line as body.
    """
    lines = _get_diff_lines(diff)
    pairs: list[tuple[int, str, str]] = []
    in_hunk = False
    for idx, line in enumerate(lines):
        if line.startswith(("@@", "diff --git ")):
            in_hunk = line.startswith("@@")
            continue
        if not (line.startswith("--- ") and _is_diff_header_line(lines, idx)):
            continue
        if in_hunk and not (idx + 2 < len(lines) and lines[idx + 2].startswith("@@")):
            continue
        pairs.append((idx, line[4:], lines[idx + 1][4:]))
    return pairs


def _get_header_path(text: str, prefix: str) -> str | None:
    """One header's path: cut at the first tab, git-unquoted, ``prefix`` stripped once."""
    path = text.split("\t", 1)[0]
    if len(path) > 1 and path.startswith('"') and path.endswith('"'):
        unquoted = _get_unquoted_git_path(path[1:-1])
        path = path if unquoted is None else unquoted
    if path == "/dev/null":
        return None
    return path.removeprefix(prefix) or None


def _get_unquoted_git_path(body: str) -> str | None:
    """Undo git's C-style path quoting, or None where git's ``unquote_c_style`` fails.

    Mirrors git: an octal escape takes a first digit 0-3 (so every byte fits), and an
    out-of-range, truncated, unknown or trailing escape fails the whole unquote, after
    which ``git apply`` reads the header text raw, quotes included.
    """
    out = bytearray()
    idx = 0
    while idx < len(body):
        if body[idx] != "\\":
            out += body[idx].encode()
            idx += 1
            continue
        escape = body[idx + 1 : idx + 4]
        if _GIT_OCTAL_ESCAPE_RE.fullmatch(escape):
            out.append(int(escape, 8))
            idx += 4
        elif (named := _GIT_QUOTE_ESCAPES.get(escape[:1])) is not None:
            out.append(named)
            idx += 2
        else:
            return None
    return out.decode("utf-8", errors="replace")


_FENCE_OPEN_RE = re.compile(r"^\s*```(?:diff|patch|unified|udiff)?\s*$", re.MULTILINE)


_FENCE_CLOSE_RE = re.compile(r"^\s*```\s*$", re.MULTILINE)


_UNIFIED_HEADER_RE = re.compile(r"^---\s+[ab]/.+$", re.MULTILINE)


_UNIFIED_HUNK_RE = re.compile(r"^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@", re.MULTILINE)


# Capturing variant — group(start_old, len_old, start_new, len_new, trailer).
# Trailer = optional `@@ section heading` suffix git emits after the second @@.
_UNIFIED_HUNK_CAPTURE_RE = re.compile(
    r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$"
)


def _strip_markdown_fences(raw: str) -> str:
    """Drop any ```diff / ``` opening + closing fences from LLM output.

    Tolerates: lone opening fence, lone closing fence, paired fences, fences
    indented by whitespace, fences with optional language tag (diff/patch/
    unified/udiff). Removes the fence LINES entirely (not just the backticks)
    so subsequent parsing sees clean diff content.
    """
    if "```" not in raw:
        return raw
    text = _FENCE_OPEN_RE.sub("", raw)
    text = _FENCE_CLOSE_RE.sub("", text)
    # Collapse the extra blank lines the substitution left behind.
    return re.sub(r"\n{3,}", "\n\n", text).strip("\n") + "\n"


def _has_unified_diff_headers(text: str) -> bool:
    """True iff `text` has both --- a/+++ b/ headers AND at least one @@ hunk."""
    if not text:
        return False
    has_minus = bool(_UNIFIED_HEADER_RE.search(text))
    # +++ shares the same line pattern shape — check separately to avoid false +
    has_plus = bool(re.search(r"^\+\+\+\s+[ab]/.+$", text, re.MULTILINE))
    has_hunk = bool(_UNIFIED_HUNK_RE.search(text))
    return has_minus and has_plus and has_hunk


def _recount_hunk_header(diff_text: str) -> str:
    """Recompute every `@@ -a,b +c,d @@` length from the actual hunk body.

    LLM-authored diffs systematically miscount the hunk lengths (b/d), yielding
    `git apply` rc=128 parser-reject. This helper walks each hunk and rewrites
    b = (context + removed) line count, d = (context + added) line count —
    leaving start offsets (a, c) and the body bytes untouched. The start offsets
    are NOT re-derived here (they depend on file position, not body shape);
    count-only repair is the in-place fix for the dominant corruption mode.
    Start-offset drift is handled by the full difflib re-derivation against the
    current file.

    Line classification per hunk body — the ``_get_diff_line_kinds`` body reading,
    so the counts agree with what ``git apply --recount`` applies:
      - '-' prefix  → removed  → counts toward old (b) only, ``--- `` included
      - '+' prefix  → added    → counts toward new (d) only, ``+++ `` included
      - any other line → context → counts toward BOTH old (b) and new (d)
      - the next ``@@ `` or ``diff --git `` line ends the current hunk body; any other
        ``@@``-prefixed line is a prefix-less body line, as git's ``recount_diff`` ends a
        body at ``@@ `` and at no other ``@@``-prefixed line
      - '\\ No newline at end of file' markers are ignored (not a content line)

    FU-3 reuses this helper to re-stamp difflib output defensively.

    Returns the diff with corrected headers; idempotent on already-correct input.
    Non-hunk text (preamble, file headers) is preserved verbatim.
    """
    if not diff_text:
        return diff_text

    lines = _get_diff_lines(diff_text, keepends=True)
    kinds = _get_diff_line_kinds(diff_text)
    out: list[str] = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        m = _UNIFIED_HUNK_CAPTURE_RE.match(line.rstrip("\n"))
        if m is None:
            out.append(line)
            i += 1
            continue

        start_old, _, start_new, _, trailer = m.groups()
        j = i + 1
        while j < n and not lines[j].startswith(("@@ ", "diff --git ")):
            j += 1
        body = lines[i + 1 : j]

        old_count = 0
        new_count = 0
        for kind, bl in kinds[i + 1 : j]:
            if bl.startswith("\\"):
                # "\ No newline at end of file" — not a content line.
                continue
            if kind == "added":
                new_count += 1
            elif kind == "removed":
                old_count += 1
            else:
                # ' ' context OR a prefix-less line difflib never emits but the
                # LLM sometimes does — count as context (both sides).
                old_count += 1
                new_count += 1

        eol = "\n" if line.endswith("\n") else ""
        out.append(
            f"@@ -{start_old},{old_count} +{start_new},{new_count} @@{trailer}{eol}"
        )
        out.extend(body)
        i = j

    return "".join(out)


def _stamp_implied_lengths(diff_text: str) -> str:
    """Expand `@@ -a +c @@` shorthand to `@@ -a,1 +c,1 @@` without touching body.

    Used only by `_unified_diff_counts_valid` to compare apples-to-apples: git's
    single-line shorthand is semantically len=1, so the validity check must not
    flag it as a mismatch against a recomputed explicit form.
    """
    if not diff_text:
        return diff_text
    out: list[str] = []
    for line in _get_diff_lines(diff_text, keepends=True):
        m = _UNIFIED_HUNK_CAPTURE_RE.match(line.rstrip("\n"))
        if m is None:
            out.append(line)
            continue
        start_old, len_old, start_new, len_new, trailer = m.groups()
        len_old = len_old if len_old is not None else "1"
        len_new = len_new if len_new is not None else "1"
        eol = "\n" if line.endswith("\n") else ""
        out.append(
            f"@@ -{start_old},{len_old} +{start_new},{len_new} @@{trailer}{eol}"
        )
    return "".join(out)


def _unified_diff_counts_valid(diff_text: str) -> bool:
    """True iff every `@@ -a,b +c,d @@` count matches its hunk body.

    F2 gate companion to `_recount_hunk_header`: a pure predicate that reports
    whether the stored counts already agree with the body, so the caller can
    distinguish "already correct" from "repaired". Single-line hunks that omit
    the `,len` form (git's `@@ -1 +1 @@` shorthand) imply len=1 — expanded on
    both sides before comparison so shorthand never reads as a mismatch.
    """
    if not diff_text:
        return True
    # Expand shorthand on the original, then compare against the body-recomputed
    # form (also shorthand-expanded since _recount_hunk_header emits explicit
    # `,len`). Equality ⟺ stored counts already agree with the body.
    original_expanded = _stamp_implied_lengths(diff_text)
    recomputed = _recount_hunk_header(original_expanded)
    return original_expanded == recomputed


def _split_fragment_lines(body: str) -> tuple[list[str], list[str], list[str]]:
    """Partition a diff fragment body into (context, added, removed) lines.

    - Added / removed lines: the '+' / '-' body lines of `_get_diff_line_kinds`.
    - Context lines: start with single space OR are plain text lines (no prefix).
    - File header pairs and '@@' lines are dropped.

    Returns raw line content WITH prefix preserved — caller decides how to use.
    """
    context: list[str] = []
    added: list[str] = []
    removed: list[str] = []
    for kind, raw_line in _get_diff_line_kinds(body):
        if kind in ("header", "hunk"):
            continue
        if kind == "added":
            added.append(raw_line)
        elif kind == "removed":
            removed.append(raw_line)
        elif raw_line.startswith(" "):
            context.append(raw_line)
        elif raw_line.strip() == "":
            # Blank line = legitimate context (file blank line).
            context.append(" ")
        else:
            # Plain text without prefix — treat as context (LLM forgot space).
            context.append(" " + raw_line)
    return context, added, removed


def _diff_is_replace_shape(diff_text: str) -> bool:
    """True iff the fragment carries BOTH added and removed lines.

    The REPLACE shape is the one the add-only rebuilders convert into a silent
    append: the removals bind to a throwaway and the rebuild uses the added lines
    alone, so the subtraction lands as an absence nobody reads. A pure-add rebuild
    is lossless and a pure-removal diff already rejects visibly at generation, so
    neither is refused — this predicate is the single SoT for that boundary.
    """
    _context, added, removed = _split_fragment_lines(diff_text)
    return bool(added) and bool(removed)


def _find_anchor_line(target_lines: list[str], context_lines: list[str]) -> int | None:
    """Locate the 1-indexed line number in target_lines where context anchors.

    Uses the FIRST non-empty context line as the anchor needle. Returns None
    if the needle isn't found (or matches >1 location, which is ambiguous).
    """
    needle: str | None = None
    for ctx in context_lines:
        stripped = ctx[1:] if ctx.startswith(" ") else ctx
        if stripped.strip():
            needle = stripped.rstrip("\n")
            break
    if needle is None:
        return None
    matches: list[int] = []
    for idx, line in enumerate(target_lines, start=1):
        if line.rstrip("\n") == needle:
            matches.append(idx)
    # Unique match required — multiple anchors = ambiguous → fall back.
    if len(matches) == 1:
        return matches[0]
    return None


def _build_synthetic_diff_at_anchor(
    *,
    rel_name: str,
    target_lines: list[str],
    anchor_idx: int,  # 1-indexed
    context_lines: list[str],
    added_lines: list[str],
) -> str:
    """Build a unified-diff with proper @@ headers using the located anchor.

    Layout:
        --- a/<rel_name>
        +++ b/<rel_name>
        @@ -<anchor>,<ctx_count> +<anchor>,<ctx_count+added_count> @@
         <context lines verbatim from target>
        +<added line 1>
        +<added line 2>

    Context lines after the anchor are pulled FROM THE FILE (not from the LLM),
    so byte-for-byte match against `git apply --check` is guaranteed. We use a
    single anchor line of context before AND after to keep the hunk minimal.
    """
    ctx_before_count = 1  # the anchor line itself
    ctx_after_count = 1 if anchor_idx < len(target_lines) else 0
    old_count = ctx_before_count + ctx_after_count
    new_count = old_count + len(added_lines)

    body: list[str] = []
    # Anchor line (1-indexed → 0-indexed slice).
    body.append(" " + target_lines[anchor_idx - 1].rstrip("\n"))
    # Insert added lines (strip the '+' if doubled; ensure single '+').
    for line in added_lines:
        # `line` already starts with '+'; preserve as-is.
        body.append(line.rstrip("\n"))
    # Trailing context line (if available).
    if ctx_after_count:
        body.append(" " + target_lines[anchor_idx].rstrip("\n"))

    header = (
        f"--- a/{rel_name}\n"
        f"+++ b/{rel_name}\n"
        f"@@ -{anchor_idx},{old_count} +{anchor_idx},{new_count} @@\n"
    )
    return header + "\n".join(body) + "\n"


def _editable_spans(target_lines: list[str]) -> list[tuple[int, int]]:
    """Return [(begin_idx, end_idx)] 1-indexed marker line numbers per region.

    Each tuple pairs an `<!-- EDITABLE:BEGIN -->` marker line with the NEXT
    `<!-- EDITABLE:END -->` marker (document order). The CONTENT of a region is
    the lines strictly between them (begin_idx+1 .. end_idx-1) — the marker
    lines themselves are NOT in-region, matching the apply-side landing-zone
    guard (`daemon-apply.sh` `_editable_regions`, which slices the text BETWEEN
    the markers). An unpaired trailing BEGIN is ignored (no region), and a
    second BEGIN before its END is folded into the open region (guard parity).
    """
    begin_tag = "<!-- EDITABLE:BEGIN -->"
    end_tag = "<!-- EDITABLE:END -->"
    spans: list[tuple[int, int]] = []
    begin: int | None = None
    for idx, line in enumerate(target_lines, start=1):
        if begin is None and begin_tag in line:
            begin = idx
        elif begin is not None and end_tag in line:
            spans.append((begin, idx))
            begin = None
    return spans


def _anchor_in_editable_region(anchor_idx: int, spans: list[tuple[int, int]]) -> bool:
    """Whether a 1-indexed line sits strictly inside any editable region.

    A line ON a marker line (begin_idx or end_idx) is NOT in-region — only the
    content lines between the markers count, mirroring the apply-side guard.
    """
    return any(begin < anchor_idx < end for begin, end in spans)


def _is_gfm_table_delimiter(line: str) -> bool:
    """Whether a line is a GFM table delimiter row (`| --- | :-: |`, `|---|`).

    Requires a pipe so a thematic break (`---`) or setext underline is NOT
    misread as a table; requires a dash so a plain pipe-bearing data row is not.
    """
    stripped = line.strip()
    if "-" not in stripped or "|" not in stripped:
        return False
    return all(ch in "|-: \t" for ch in stripped)


def _gfm_table_line_set(target_lines: list[str]) -> set[int]:
    """1-indexed line numbers that form a GFM table block (header+delimiter+rows).

    A regenerated diff must never insert a non-pipe line BETWEEN two of these
    rows — that splits the table (the qa-code-reviewer.md RC1 corruption: a
    re-anchor landed on the Error Recovery table interior). A block is anchored
    on a delimiter row whose immediately-preceding line is a pipe-bearing header,
    and extends through the contiguous run of pipe-bearing data rows below it.
    """
    table_lines: set[int] = set()
    n = len(target_lines)
    for i in range(1, n):  # a delimiter cannot be the first line (needs a header)
        if not _is_gfm_table_delimiter(target_lines[i].rstrip("\n")):
            continue
        header = target_lines[i - 1].rstrip("\n")
        if "|" not in header or not header.strip():
            continue  # a delimiter with no pipe-bearing header above is not a table
        table_lines.add(i)      # 1-indexed header   = (i-1)+1
        table_lines.add(i + 1)  # 1-indexed delimiter = i+1
        for j in range(i + 1, n):  # 0-indexed data rows below the delimiter
            row = target_lines[j].rstrip("\n")
            if not row.strip() or "|" not in row:
                break  # a blank / non-pipe line terminates the table block
            table_lines.add(j + 1)
    return table_lines


def _splits_gfm_table(anchor: int, table_lines: set[int]) -> bool:
    """Whether a post-`anchor` insertion point splits a GFM table block.

    True when both the 1-indexed `anchor` line and its successor are table rows —
    landing a synthetic-diff insertion there breaks the table (qa-code-reviewer.md
    RC1). Shared by `_safe_reanchor_candidate` and `_resolve_in_region_anchor`.
    """
    return anchor in table_lines and (anchor + 1) in table_lines


def _safe_reanchor_candidate(
    anchor: int,
    target_lines: list[str],
    spans: list[tuple[int, int]],
    table_lines: set[int],
) -> bool:
    """Whether a 1-indexed line is a SAFE synthetic-diff anchor.

    Safe = a non-blank content line whose post-anchor insertion point neither
    SPLITS a GFM table block (both `anchor` and its successor are table rows) nor
    drags an out-of-region trailing-context line into the hunk. A blank trailing
    context (guard-skipped) or EOF (no trailing context emitted) is also safe.
    """
    n = len(target_lines)
    if anchor < 1 or anchor > n:
        return False
    if not target_lines[anchor - 1].strip():
        return False  # need a non-blank needle for git apply to land
    # NEVER land inside a GFM table — an insertion whose split point sits between
    # two table rows breaks the table (qa-code-reviewer.md RC1).
    if _splits_gfm_table(anchor, table_lines):
        return False
    if anchor >= n:
        return True  # last file line → no trailing context emitted
    trailing = target_lines[anchor]  # 0-indexed anchor = (anchor+1)th line
    if not trailing.strip():
        return True  # blank trailing context is skipped by the guard
    return _anchor_in_editable_region(anchor + 1, spans)


def _find_last_editable_end(target_lines: list[str]) -> int | None:
    """Return the 1-indexed line number of the LAST <!-- EDITABLE:END --> tag.

    Used as the safest deterministic insertion point — agents define these
    regions explicitly to mark mutation-safe zones.
    """
    last: int | None = None
    needle = "<!-- EDITABLE:END -->"
    for idx, line in enumerate(target_lines, start=1):
        if needle in line:
            last = idx
    return last


def _build_difflib_append_diff(
    *,
    rel_name: str,
    target_lines: list[str],
    added_lines: list[str],
) -> str:
    """Construct a syntactically-valid unified diff via difflib.

    Inserts `added_lines` either:
      - Just BEFORE the last <!-- EDITABLE:END --> tag (preserves agent's
        editable-region convention), OR
      - At end of file if no such tag exists.

    difflib.unified_diff guarantees correct @@ line numbers and context, so
    the result is always parseable by `git apply --check` (rc=0 or rc=1, but
    never rc=128 parser-reject).

    If `added_lines` is empty, returns "" (caller already filtered, but be safe).
    """
    if not added_lines:
        return ""

    # Strip the '+' prefix; we're constructing the AFTER state, not a diff.
    addition_text_lines = [line[1:] if line.startswith("+") else line for line in added_lines]
    # Ensure each addition ends with a newline (matches splitlines(keepends=True) shape).
    addition_text_lines = [
        (line if line.endswith("\n") else line + "\n") for line in addition_text_lines
    ]

    insertion_point = _find_last_editable_end(target_lines)
    if insertion_point is None:
        # Append to EOF.
        before = target_lines
        after = target_lines + addition_text_lines
    else:
        # Insert BEFORE the EDITABLE:END line (so the new content stays inside
        # the editable region).
        before = target_lines
        after = (
            target_lines[: insertion_point - 1]
            + addition_text_lines
            + target_lines[insertion_point - 1 :]
        )

    diff_iter = difflib.unified_diff(
        before,
        after,
        fromfile=f"a/{rel_name}",
        tofile=f"b/{rel_name}",
        n=3,
        lineterm="\n",
    )
    return "".join(diff_iter)


def _diff_header_target_basename(diff: str) -> str | None:
    """Return the basename declared by the diff's first ``+++`` line, or None.

    None is returned when the diff carries no ``+++`` line (a header-less
    append-only fragment asserts no target file — valid by construction). A line
    that is the new side of a header pair is read by ``_get_header_path``. Any
    other ``+++`` line takes the raw reading (prefix-stripped, cut at a tab), so a
    header-less fragment carrying one still fails the gate's basename match.
    """
    new_header_texts = {
        idx + 1: new_text for idx, _old_text, new_text in _get_diff_header_pairs(diff)
    }
    for idx, line in enumerate(_get_diff_lines(diff)):
        if not line.startswith("+++"):
            continue
        if idx in new_header_texts:
            path = _get_header_path(new_header_texts[idx], "b/")
        else:
            path = line[3:].strip().split("\t", 1)[0].strip()
            path = path[2:] if path.startswith(("a/", "b/")) else path
        return path.rsplit("/", 1)[-1] if path else None
    return None


def _get_foreign_header_basename(diff: str, name: str) -> str | None:
    """A declared target other than ``name`` — the first ``+++`` line's, else a later header pair's."""
    first = _diff_header_target_basename(diff)
    if first is not None and first != name:
        return first
    for _idx, _old_text, new_text in _get_diff_header_pairs(diff):
        path = _get_header_path(new_text, "b/")
        basename = path.rsplit("/", 1)[-1] if path else None
        if basename is not None and basename != name:
            return basename
    return None


def _diff_deletes_file(diff: str) -> bool:
    """True iff any header pair's new path is ``/dev/null`` — a whole-file delete."""
    return any(
        new_text.split("\t", 1)[0] == "/dev/null"
        for _idx, _old_text, new_text in _get_diff_header_pairs(diff)
    )


def _count_kind_lines(diff: str, kind: DiffLineKind) -> int:
    """Count body lines of `kind` under the single diff body reading."""
    return sum(1 for line_kind, _line in _get_diff_line_kinds(diff) if line_kind == kind)


def _count_added_lines(diff: str) -> int:
    return _count_kind_lines(diff, "added")


def _count_removed_lines(diff: str) -> int:
    return _count_kind_lines(diff, "removed")
