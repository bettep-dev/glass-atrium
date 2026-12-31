"""Apply-time landing-zone guard: does a unified diff land inside the target's EDITABLE regions?

The one copy of the guard: daemon-apply.sh runs this file (diff on stdin, target path as
argv[1], the row's generator input version as argv[2], verdict on stdout) and daemon_cycle
imports get_verdict, so the trial gate and the apply never diverge. Verdict contract:
daemon-apply.sh → assert_diff_in_editable_region.
A second form, `--outside-region BEFORE AFTER`, prints get_outside_region_verdict for two
files on disk: daemon-apply.sh → verify_patched asks it after the real write.
Stdlib only, on the install's python3 3.9 floor; its one import beyond that is the cycle's
diff_shape module (stdlib only too), for the target question the apply's path pin also asks.

Two layers, both must pass:
  1. the anchor scan — each hunk's context/removed text is found inside some region. It reads
     TEXT, so on its own it is satisfiable by a coincidence: `---` is a substring of every table
     delimiter row (`|---|---|`), so a hunk anchored on the frontmatter fence reads in-region.
     An addition at a region's first or last line also carries the marker, and the lines past
     it, as context: they are neutral, and the positional check then has to prove the landing.
     Only on a row whose input set placed it there by its own lines (has_placed_edges).
  2. the positional check — the diff is applied to a scratch copy with the apply's own
     `git apply` flags, and every byte OUTSIDE the editable spans (frontmatter, marker lines,
     protected sections) must come out identical. This is the layer that decides; the scan
     stays because its verdict tokens are what the apply logs and the suites pin.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile

# The target question's one owner lives in the cycle's package, beside this directory. Run as a
# file, this module sees only its own directory; under daemon_cycle the parent is already there.
_AUTOAGENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _AUTOAGENT_DIR not in sys.path:
    sys.path.insert(0, _AUTOAGENT_DIR)

from daemon_cycle_parts.diff_shape import get_pinned_target_violation  # noqa: E402

_BEGIN = "<!-- EDITABLE:BEGIN -->"
_END = "<!-- EDITABLE:END -->"
# The scratch tree mirrors the apply's `--directory=<agents>` resolution of a bare-basename header.
_SCRATCH_SUBDIR = "agents"
_GIT_TIMEOUT_SECS = 15

# The first generator input set (daemon_cycle.GENERATOR_INPUT_VERSION) whose rows hold an addition
# beside a marker only where the addition's own lines put it.
_PLACED_EDGE_SET = 3
_INPUT_VERSION = re.compile(r"gen-inputs-([0-9]+)")


def has_placed_edges(input_version: str) -> bool:
    """True when a row of this input set may be read beside a marker.

    A diff of an earlier set, or of a row without one, can stand at the end of the file's last
    region because its context named no place. Its text does not say so → refused as written.
    """
    found = _INPUT_VERSION.fullmatch(input_version)
    return found is not None and int(found.group(1)) >= _PLACED_EDGE_SET


def get_verdict(diff_text: str, target_path: str, *, is_edge_read: bool = True) -> str:
    """The guard's verdict on diff_text against the file at target_path.

    is_edge_read: a hunk that fails as written gets its second reading, by the region side.
    """
    # git apply breaks a diff and a body at "\n" alone
    # str.splitlines also breaks at FF, U+0085, U+2028 and a lone CR
    # a translating open rewrites a lone CR to "\n"
    lines = [ln.removesuffix("\r") for ln in diff_text.split("\n")]

    # Header-less Strategy-B fragment → EOF append, outside any region. Reject.
    has_minus_header = any(ln.startswith("--- ") for ln in lines)
    has_plus_header = any(ln.startswith("+++ ") for ln in lines)
    if not (has_minus_header and has_plus_header):
        return "header_less"

    try:
        with open(target_path, encoding="utf-8", newline="") as fh:
            current = fh.read()
    except OSError:
        return "read_error"  # loud-fail: NEVER pass-through

    regions = _editable_regions(current)
    if not regions:
        return "no_marker"

    # Hunk-aware scan. A unified diff lands each hunk by matching its ANCHOR
    # lines (context + removed) against the current file at one position; the
    # added lines are placed among those anchors. The landing zone of a hunk is
    # decided by where its anchors sit:
    #   1. Every removed/context line the file CONTAINS must sit inside an
    #      editable region — an anchor in a protected zone = reject.
    #   2. Each hunk MUST carry at least one anchor resolving inside a region.
    #      A pure-add hunk with no in-region anchor cannot be confirmed to land
    #      editable → reject (fail-closed).
    #   3. A hunk that fails 1 or 2 as written is read once more by its region side alone,
    #      where is_edge_read allows it.
    hunks = []
    current_hunk = None
    for raw in lines:
        if raw.startswith("@@"):
            current_hunk = []
            hunks.append(current_hunk)
            continue
        if current_hunk is None:
            continue  # pre-hunk header lines
        current_hunk.append(raw)

    if not hunks:
        return "out_of_region"  # headers but no hunk body = malformed

    is_edge = False
    for hunk in hunks:
        if _is_anchored(hunk, current, regions):
            continue
        if not is_edge_read or not _is_anchored(_get_region_side(hunk), current, regions):
            return "out_of_region"
        is_edge = True

    # Post-region structural integrity (RC1). Every hunk anchors in-region, but
    # an in-region insert can STILL split a GFM table by dropping a non-pipe line
    # between two table rows — invisible to the containment scan above. Reject on
    # the post-apply table-break view (fail-closed, same as out_of_region).
    if _breaks_table(hunks):
        return "table_break"

    # Positional layer: where the bytes actually land decides, not what the hunk text resembles.
    return _get_positional_verdict(diff_text, target_path, is_edge=is_edge)


def _is_anchored(hunk, current, regions):
    """True when the hunk's removed and context lines read as in-region text, at least one of them.

    - blank lines and added lines → no landing signal
    - context the file does not hold → no signal either (stale, git's to refuse)
    """
    has_anchor = False
    for raw in hunk:
        marker, text = raw[:1], raw[1:].strip()
        if marker not in ("-", " ") or not text:
            continue
        if any(text in region for region in regions):
            has_anchor = True
        elif marker == "-" or raw[1:] in current:
            return False
    return has_anchor


def _get_region_side(hunk):
    """A pure-add hunk without its marker lines and the context on their protected side.

    - a marker is the same text at every region → it tells the sides apart, never names a region
    - a removed line, or a line added on the protected side → the hunk comes back whole, and the
      scan refuses it
    """
    markers = [raw.strip() for raw in hunk if _is_marker_context(raw)]
    is_inside = markers[:1] != [_BEGIN]
    region_side = []
    for raw in hunk:
        if raw.startswith("-") or (raw.startswith("+") and not is_inside):
            return hunk
        if _is_marker_context(raw):
            is_inside = raw.strip() == _BEGIN
        elif is_inside:
            region_side.append(raw)
    return region_side


def _is_marker_context(raw):
    return raw.startswith(" ") and raw.strip() in (_BEGIN, _END)


def _get_positional_verdict(diff_text, target_path, *, is_edge):
    """Apply the diff to a scratch copy and compare the bytes outside the editable spans.

    - foreign_target: the patch, as git reads it, touches a path other than the target —
      on the real tree it would land on a sibling the before-image does not cover.
    - dry_run_error: git could not run, or the scratch copy vanished (a deleting patch) —
      fail-closed, the positional layer is never skipped silently.
    - a diff git will not apply lands no bytes on the scratch copy and none on the real
      target either: it stays `ok` here so the apply reports it as needs_regen, its
      existing route; verify_patched re-checks the same invariant after the real write.
    - is_edge: the scan read a region side alone, so only this check vouches for the landing →
      an unappliable diff stays out_of_region, a line-ending conversion outside the regions
      counts as a change.
    """
    status, before, after = _get_dry_run(diff_text, target_path)
    if status in ("foreign_target", "dry_run_error"):
        return status
    if status == "unappliable":
        return "out_of_region" if is_edge else "ok"
    return get_outside_region_verdict(before, after, is_crlf_folded=not is_edge)


def _get_dry_run(diff_text, target_path):
    """(status, before, after): the target's bytes around a scratch `git apply` of the diff."""
    name = os.path.basename(target_path)
    try:
        workdir = tempfile.mkdtemp(prefix="landing-zone-guard-")
    except OSError:
        return ("dry_run_error", b"", b"")
    try:
        copy = os.path.join(workdir, _SCRATCH_SUBDIR, name)
        os.mkdir(os.path.dirname(copy))
        shutil.copyfile(target_path, copy)
        with open(copy, "rb") as fh:
            before = fh.read()
        # Same normalisation as apply_diff: every trailing newline stripped, exactly one added.
        patch = os.path.join(workdir, "proposal.diff")
        patch_text = diff_text.rstrip("\n") + "\n"
        with open(patch, "w", encoding="utf-8", newline="") as fh:
            fh.write(patch_text)
        git_apply = ["-C", workdir, "apply", "--recount", f"--directory={_SCRATCH_SUBDIR}"]
        # The apply's path pin asks the same question of the same reading; one function owns it.
        # No summary lines here: a mode change is the shape gate's to refuse, under its own name.
        if get_pinned_target_violation(
            patch_text,
            f"{_SCRATCH_SUBDIR}/{name}",
            directory=_SCRATCH_SUBDIR,
            cwd=workdir,
            with_summary=False,
        ):
            return ("foreign_target", before, b"")
        if _run_git([*git_apply, "--whitespace=nowarn", patch]).returncode != 0:
            return ("unappliable", before, b"")
        with open(copy, "rb") as fh:
            return ("applied", before, fh.read())
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return ("dry_run_error", b"", b"")
    finally:
        if _is_delete_target(workdir):
            shutil.rmtree(workdir, ignore_errors=True)


def _is_delete_target(path):
    """The recursive delete's path guard: False for an empty, relative or filesystem-root path."""
    return bool(path) and os.path.isabs(path) and os.path.normpath(path).strip(os.sep) != ""


def _run_git(args):
    return subprocess.run(  # nosec — list form, no shell
        ["git", *args], capture_output=True, text=True, check=False, timeout=_GIT_TIMEOUT_SECS
    )


def get_outside_region_verdict(
    before: bytes, after: bytes, *, is_crlf_folded: bool = True
) -> str:
    """ok when `after` differs from `before` only INSIDE before's editable regions.

    - no_marker: before holds no region, so no byte of it is editable.
    - marker_changed: a marker was added or dropped — the boundary every later check reasons
      against moved, even where the bytes around it still line up.
    - outside_region_changed: a byte of the frontmatter, a marker line or a protected section
      differs.
    is_crlf_folded: CRLF reads as LF on both sides, since git's write can convert line endings of
    lines the diff never names, and a line-ending conversion is not a protected-zone edit.
    """
    if is_crlf_folded:
        before, after = before.replace(b"\r\n", b"\n"), after.replace(b"\r\n", b"\n")
    before_count, before_outside, before_markers = _get_outside_spans(before)
    if before_count == 0:
        return "no_marker"
    _after_count, after_outside, after_markers = _get_outside_spans(after)
    if after_markers != before_markers:
        return "marker_changed"
    if after_outside != before_outside:
        return "outside_region_changed"
    return "ok"


def _get_outside_spans(data: bytes):
    """(region count, the byte spans outside every region in order, (BEGIN count, END count)).

    Same pairing as _editable_regions: a BEGIN with no END after it opens no region. Each
    marker belongs to the outside span beside it, so a marker edit is an outside edit.
    """
    begin, end = _BEGIN.encode("ascii"), _END.encode("ascii")
    spans = []
    pos = 0
    while True:
        b = data.find(begin, pos)
        if b == -1:
            break
        e = data.find(end, b + len(begin))
        if e == -1:
            break
        spans.append(data[pos : b + len(begin)])
        pos = e
    spans.append(data[pos:])
    return (len(spans) - 1, spans, (data.count(begin), data.count(end)))


def touches_frontmatter(diff_text: str, target_path: str) -> bool:
    """True when the diff changes the target's frontmatter span or the line abutting it.

    Decided by POSITION, never by key name: the span is line 1 (`---`) through the closing
    `---`, plus the one line after it. A key the daemon has no name for (permissionMode,
    hooks, a quoted or indented identity key) is frontmatter because of where it lands.
    - the diff applies to a scratch copy: the span before and after is compared, so a hunk
      git relocates by context is judged where it lands, not where its header claims.
    - the diff does not apply, or names another path: the hunk headers' own line numbers
      decide (static reading) — such a diff lands nowhere today, the reading is a hint.
    - the target is not a regular file: nothing can land, False.
    - the target cannot be read: True (fail-closed, a human looks).
    """
    if not diff_text.strip() or not os.path.isfile(target_path):
        return False
    status, before, after = _get_dry_run(diff_text, target_path)
    if status == "applied":
        return _get_frontmatter_span(before)[0] != _get_frontmatter_span(after)[0]
    if status == "dry_run_error":
        try:
            with open(target_path, "rb") as fh:
                before = fh.read()
        except OSError:
            return True
    return _hunks_reach_line(diff_text, _get_frontmatter_span(before)[1])


def _get_frontmatter_span(data: bytes):
    """(span bytes, last protected line number): the frontmatter plus the line abutting it.

    (b"", 0) when line 1 is not a `---` fence. An unclosed fence makes the whole file the span.
    """
    lines = data.replace(b"\r\n", b"\n").split(b"\n")
    if lines[0].rstrip() != b"---":
        return (b"", 0)
    for idx in range(1, len(lines)):
        if lines[idx].rstrip() == b"---":
            return (b"\n".join(lines[: idx + 2]), idx + 2)
    return (b"\n".join(lines), len(lines))


_HUNK_HEADER = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@")


def _hunks_reach_line(diff_text, last_line):
    """True when a hunk adds or removes a line at or above old-side line `last_line`.

    Walks each hunk body with the old-side line counter the header starts: context and removed
    lines advance it, an added line lands before the line it currently points at. Context that
    merely overlaps the span is not a change.
    """
    if last_line <= 0:
        return False
    old_line = None
    for line in diff_text.split("\n"):
        header = _HUNK_HEADER.match(line)
        if header:
            # A zero-count old side names the line the insertion FOLLOWS (`-0,0` = file top).
            old_line = int(header.group(1)) + (1 if header.group(2) == "0" else 0)
            old_line = max(old_line, 1)
            continue
        if old_line is None or line.startswith("\\"):
            continue
        if line.startswith("diff "):
            old_line = None
            continue
        if line.startswith(("+", "-")):
            if old_line <= last_line:
                return True
            if line.startswith("+"):
                continue
        old_line += 1
    return False


def _editable_regions(text):
    """Body substrings between each EDITABLE BEGIN/END marker pair (doc order)."""
    begin = _BEGIN
    end = _END
    regions = []
    pos = 0
    while True:
        b = text.find(begin, pos)
        if b == -1:
            break
        e = text.find(end, b + len(begin))
        if e == -1:
            break  # unbalanced trailing BEGIN with no END → ignore (no region)
        regions.append(text[b + len(begin) : e])
        pos = e + len(end)
    return regions


def _row_is_pipe(body):
    """A GFM table row/separator (incl. the '|---|' header rule): the stripped
    line begins with '|'."""
    return body.strip().startswith("|")


def _breaks_table(hunks):
    """True when a hunk inserts a contiguous run of ADDED non-pipe lines directly
    between two GFM table rows (a pipe-row immediately before AND after the run).
    Reasons on the POST-APPLY (new-side) view of each hunk — context + added
    lines in document order, removed lines dropped — so it catches a diff that
    lands inside an editable region yet splits a table block. Mirrors RC1: two
    non-pipe lines relocated into an Error Recovery table interior. A pure
    table-row addition (the added line is itself '|...|') and any insert NOT
    bounded by pipe rows on both sides are admitted (no false positive on append-
    after-table, prepend-before-table, or text between two separate tables)."""
    return any(_has_bounded_insert(_get_new_side(hunk)) for hunk in hunks)


def _get_new_side(hunk):
    """The hunk's post-apply view: (is_added, body) per line, in document order."""
    new_side = []
    for raw in hunk:
        if not raw:
            new_side.append((False, ""))  # blank context line
            continue
        marker, body = raw[0], raw[1:]
        if marker == "-":
            continue  # removed → absent post-apply
        if marker == "+":
            new_side.append((True, body))
        elif marker == " ":
            new_side.append((False, body))
        # other markers ('\' no-newline-at-EOF) carry no table signal
    return new_side


def _has_bounded_insert(new_side):
    """True when a run of added non-pipe lines sits between two pipe rows."""
    n = len(new_side)
    i = 0
    while i < n:
        is_added, body = new_side[i]
        if is_added and not _row_is_pipe(body):
            # extend over a run of consecutive added non-pipe lines (RC1
            # inserted TWO) so the bounding pipe-rows are tested once.
            run_end = i
            while (
                run_end < n
                and new_side[run_end][0]
                and not _row_is_pipe(new_side[run_end][1])
            ):
                run_end += 1
            before_pipe = i - 1 >= 0 and _row_is_pipe(new_side[i - 1][1])
            after_pipe = run_end < n and _row_is_pipe(new_side[run_end][1])
            if before_pipe and after_pipe:
                return True
            i = run_end
        else:
            i += 1
    return False


def _read_bytes(path: str) -> bytes:
    with open(path, "rb") as fh:
        return fh.read()


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--outside-region":
        sys.stdout.write(
            get_outside_region_verdict(_read_bytes(sys.argv[2]), _read_bytes(sys.argv[3]))
        )
    else:
        # Bytes, not the translating text layer: the dry-run must apply the bytes apply_diff
        # writes (a text read folds CRLF and a lone CR into "\n"). A non-UTF-8 diff still
        # fails loudly.
        row_input_version = sys.argv[2] if len(sys.argv) > 2 else ""
        sys.stdout.write(
            get_verdict(
                sys.stdin.buffer.read().decode("utf-8"),
                sys.argv[1],
                is_edge_read=has_placed_edges(row_input_version),
            )
        )
