"""The diff shape gate: why a diff is not a plain text edit of one target file, read from the
diff's own header lines and from what `git apply --numstat --summary` says about it. A diff git
cannot parse gets no verdict here; the applicability gate owns that. A git that does not run
is a violation, not a diff git cannot parse.

Split out of daemon_cycle.py, which imports the gate from here. The header and summary tables it
matches against live in diff_scans.py. Nothing here reads a daemon_cycle global: a test's patch
of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import subprocess

from daemon_cycle_parts.diff_scans import (
    _FORBIDDEN_DIFF_HEADER_PREFIXES,
    _FORBIDDEN_SUMMARY_PREFIXES,
)


def _get_git_failure() -> str | None:
    """Why git itself does not run here, else None (git runs; it could not parse the diff)."""
    try:
        probe = subprocess.run(  # nosec — list form, no shell=True
            ["git", "--version"],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"git --version failed to run: {type(exc).__name__}"
    if probe.returncode != 0:
        return f"git --version exited {probe.returncode}"
    return None


def _get_diff_shape_violation(diff: str, target_name: str) -> str | None:
    """Why ``diff`` is not a plain text edit of ``target_name`` alone, else None.

    Two independent checks, both required to pass:

    1. Textual: no column-0 git extended-header line (binary, rename, copy,
       create, delete, mode). Paths are left to git's own reading below and to
       the basename gate (``_get_foreign_header_basename``), which tells a
       header from a hunk line that merely starts with dashes.
    2. Git's own reading: ``git apply --numstat --summary`` must list exactly one
       path, with numeric (non-binary) counts, basename ``target_name``, and no
       structural summary line. The diff is read as written and, when that
       fails to parse, with ``--recount`` as the apply step reads it. A diff
       neither reading can parse is not a violation here — the applicability
       gate owns parseability and its repair ladder — as long as git itself
       runs: when ``git --version`` fails too, that is the violation.
    """
    for line in diff.splitlines():
        if line.startswith(_FORBIDDEN_DIFF_HEADER_PREFIXES):
            return f"extended git header {line[:40]!r}"
    payload = diff if diff.endswith("\n") else diff + "\n"
    # Read the diff as written first, then the way the apply reads it: the apply
    # step runs `git apply --recount`, which repairs hunk counts a plain parse
    # rejects. Without the second reading a diff with wrong counts gets no shape
    # verdict here and is then applied, to whatever path git finds in it.
    result = None
    for extra in ((), ("--recount",)):
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                ["git", "apply", *extra, "--numstat", "--summary", "-"],
                input=payload,
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"git apply --numstat failed to run: {type(exc).__name__}"
        if result.returncode == 0:
            break
    if result is None or result.returncode != 0:
        # Neither reading parsed. A git that does not run at all ends here too,
        # and that is not "no violation": every diff would pass this gate.
        return _get_git_failure()
    paths: list[str] = []
    for line in result.stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith(_FORBIDDEN_SUMMARY_PREFIXES):
            return f"git reports a structural change {stripped[:60]!r}"
        fields = line.split("\t")
        if len(fields) == 3:
            added, removed, path = fields
            if not (added.isdigit() and removed.isdigit()):
                return f"git reports a binary change to {path!r}"
            paths.append(path)
    if len(paths) > 1:
        return f"diff touches {len(paths)} files"
    # An empty path (a quoted-empty header) names no file; the basename gate's
    # quoted-path correction rewrites it onto the target before storage.
    if paths and paths[0] and paths[0].rsplit("/", 1)[-1] != target_name:
        return f"git reports the diff touches {paths[0]!r}"
    return None
