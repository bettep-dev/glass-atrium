"""The stale-diff checks: whether a stored diff still applies to its target file as it is now (a
real `git apply --recount --check` in the target's own repository), whether a proposal's diff is
stale (a context line that drifted, or an apply that fails), and the re-derivation of a stale
diff's added lines against the current file. The apply check runs git and writes one temporary
patch file; nothing here touches PG.

Split out of daemon_cycle.py, which imports the names it calls from here. Stdlib and sibling
parts only. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches
only the code that stays in daemon_cycle.py. Tests replace `_proposal_diff_is_stale` and
`_rederive_diff_against_file` on daemon_cycle; their caller stays there and reads that binding.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

from daemon_cycle_parts.diff_scans import _diff_context_lines
from daemon_cycle_parts.diff_text import (
    _build_difflib_append_diff,
    _build_synthetic_diff_at_anchor,
    _editable_spans,
    _get_diff_lines,
    _recount_hunk_header,
    _split_fragment_lines,
)
from daemon_cycle_parts.markdown_anchor import _resolve_in_region_anchor
from daemon_cycle_parts.removal_evidence import _warn_removal_refusal

def _diff_applies_to_file(diff_text: str, target_file: Path) -> bool:
    """True iff `git apply --check` returns rc 0 against the CURRENT target file.

    Runs `git -C <target_file.parent> apply --recount --check <tmp>` so the
    diff's relative `+++ b/<basename>` path resolves to THIS file in ITS repo —
    not the daemon's default agents dir. `--recount` lets git tolerate stale @@
    line counts and judge applicability purely on hunk content + offsets, so the
    verdict isolates the "does the patch fit the current file" question (offset
    collision, context drift) from the orthogonal @@-count-syntax question that
    `_validate_unified_diff` / the F2 gate already own.

    Return semantics (stale ⇔ NOT applies):
      - rc 0   → patch applies cleanly here → applies=True
      - rc 1   → "patch does not apply" (context/offset collision — e.g. a
                 sibling proposal already occupies the same @@ region) → False
      - rc 128 → parser-reject / no such file → False
      - other  → conservative non-apply → False

    Edge cases:
      - empty diff → False (nothing applies)
      - target missing → False (caller short-circuits missing→stale upstream)
      - subprocess failure (OSError / timeout) → False (loud-fail: logged here,
        treated as non-applying so the caller re-derives rather than trusting a
        diff we could not verify)
    """
    if not diff_text.strip() or not target_file.exists():
        return False
    repo_dir = target_file.parent
    payload = diff_text if diff_text.endswith("\n") else diff_text + "\n"
    fd, tmp_path = tempfile.mkstemp(prefix="daemon-applycheck-", suffix=".diff")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                ["git", "-C", str(repo_dir), "apply", "--recount", "--check", tmp_path],
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            # Loud-fail per self-improve-hygiene: log the named failure, treat as
            # non-applying (→ stale → re-derive) rather than silently swallowing.
            sys.stderr.write(
                f"[daemon-cycle] FU-3 apply-check subprocess failure for "
                f"{target_file.name}: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
            return False
        return result.returncode == 0
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _proposal_diff_is_stale(diff_text: str, target_file: Path) -> bool:
    """True iff the stored diff cannot apply cleanly to the CURRENT file.

    Two independent staleness signals (either ⇒ stale):

      1. Context drift (FU-3 spec, anchor-match < 100%): a context line in the
         stored diff no longer appears verbatim in the current file → the line
         offsets have drifted, so the diff would apply at the wrong location.
      2. Apply failure: the stored diff fails `git apply --check` against the
         CURRENT target file (rc != 0). This catches BOTH:
           - rc=128 — wrong @@ counts / parser-reject authored on an earlier
             cycle (the F2 corruption class, ids 174/184 pattern), AND
           - rc=1   — "patch does not apply": context lines still present but a
             sibling proposal already occupies the same @@ region, so the hunk
             collides (the #173-vs-#178 pattern). Context-match alone (Signal 1)
             does NOT catch this — only an actual apply-check does.
         Either way difflib re-derivation against the current file is the fix.

    Signal (2) is a REAL apply-check (`_diff_applies_to_file`, rc 0 ⇔
    applies) against `target_file`'s own repo — NOT the syntax-only
    `_validate_unified_diff` parser-reject gate, which returns True for rc=1
    and so masks the collision-stale case. The invariant is:
    stale ⇔ NOT (git apply --check rc 0 against the current file).

    Edge cases:
      - target file missing → stale=True (cannot apply against absent file)
      - diff has NO context lines (pure-append at EOF) → context-drift signal
        skipped; apply-check signal still evaluated
      - file read error → stale=True (conservative; surfaced by caller logging)
    """
    if not target_file.exists():
        return True

    # Signal 1 — context drift.
    context = _diff_context_lines(diff_text)
    if context:
        try:
            file_lines = {
                ln.rstrip("\n")
                for ln in _get_diff_lines(target_file.read_bytes().decode("utf-8"))
            }
        except OSError:
            return True
        if any(ctx.rstrip("\n") not in file_lines for ctx in context):
            return True

    # Signal 2 — non-applyable against the CURRENT file (rc != 0 ⇒ stale):
    # rc=1 collision (sibling proposal owns the @@ region) OR rc=128 parser
    # reject (wrong counts). stale ⇔ NOT applies.
    return not _diff_applies_to_file(diff_text, target_file)


def _rederive_diff_against_file(diff_text: str, target_file: Path) -> str:
    """Re-synthesize a stale diff's ADDED lines against the CURRENT file.

    Reuses the existing fragment→diff machinery (`_split_fragment_lines` +
    anchor synthesis + difflib append) but keyed to today's file content, so
    the resulting @@ offsets + context are correct for the current file.

    Path selection (mirrors `_normalize_to_unified_diff`):
      - context anchor still uniquely present + added-only → anchor synthesis
      - otherwise → difflib insert before last EDITABLE:END (or EOF append)

    Returns "" when the file is missing/unreadable or there are no added lines
    (caller treats "" as "cannot regenerate — leave pending diff untouched").
    The output is passed through `_recount_hunk_header` defensively (F2 reuse).
    """
    if not target_file.exists():
        return ""
    try:
        target_lines = target_file.read_text(encoding="utf-8").splitlines(keepends=True)
    except OSError:
        return ""

    context_lines, added_lines, removed_lines = _split_fragment_lines(diff_text)
    if not added_lines:
        return ""
    # A REPLACE diff re-derived through either builder below comes back as a pure
    # append — both take added lines only — so the removal it was written to make
    # disappears. Refuse instead; the caller's existing unrecoverable arm handles "".
    if removed_lines:
        _warn_removal_refusal(
            site="stale re-derivation",
            target_file=target_file,
            removed_count=len(removed_lines),
        )
        return ""

    rel_name = target_file.name
    # Mirror _normalize_to_unified_diff's EDITABLE-region membership guard so a
    # regenerated diff cannot re-fossilize an out-of-region anchor (the FU-3
    # reuse path that reproduced dev-front.md:49). Out-of-region or no resolved
    # anchor → difflib append; region-less file → append (the guard rejects it).
    spans = _editable_spans(target_lines)
    synthetic_anchor = _resolve_in_region_anchor(target_lines, context_lines, spans)
    if synthetic_anchor is not None:
        rebuilt = _build_synthetic_diff_at_anchor(
            rel_name=rel_name,
            target_lines=target_lines,
            anchor_idx=synthetic_anchor,
            context_lines=context_lines,
            added_lines=added_lines,
        )
    else:
        rebuilt = _build_difflib_append_diff(
            rel_name=rel_name,
            target_lines=target_lines,
            added_lines=added_lines,
        )
    # Defensive recount — builders already emit correct counts; this guards
    # against any future builder regression.
    return _recount_hunk_header(rebuilt)
