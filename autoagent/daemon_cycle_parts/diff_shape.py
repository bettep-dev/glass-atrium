"""The diff shape gate: why a diff is not a plain text edit of one target file, read from the
diff's own header lines and from what `git apply --numstat --summary` says about it. A diff git
cannot parse gets no verdict here; the applicability gate owns that. A git that does not run
is a violation, not a diff git cannot parse.

The one copy of the gate. daemon_cycle.py imports it for a diff it is about to store, and
daemon-apply.sh runs this file for the stored row it is about to apply, which also covers a row
written to the database directly:

    python3 diff_shape.py shape TARGET_NAME DIFF_FILE

    python3 diff_shape.py pin EXPECTED_PATH GIT_ROOT DIRECTORY DIFF_FILE

Each prints the violation and exits 1, or prints nothing and exits 0. Any other exit is a check
that did not run, and the apply refuses the row on it.

`shape` is the gate above. `pin` asks only the target question, of git's reading as the apply
itself reads the diff (get_pinned_target_violation). That question, "does git read this diff as
an edit of the target alone", has one owner here, _get_target_violation: the gate's last step,
the apply's path pin and the landing-zone guard's scratch run (lib/landing_zone_guard.py) all
end in it.

The header and summary tables it matches against live in diff_scans.py. Nothing here reads a
daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

if __package__ in (None, ""):
    # Run as a file: the first search path is this directory, where a module of this package would
    # shadow a standard one. Put the package's parent there instead, as under daemon_cycle.py.
    sys.path[0] = str(Path(__file__).resolve().parent.parent)

from daemon_cycle_parts.diff_scans import (  # noqa: E402 — after the search path is set
    _FORBIDDEN_DIFF_HEADER_PREFIXES,
    _FORBIDDEN_SUMMARY_PREFIXES,
)

_GIT_TIMEOUT_SECS = 15
EXIT_VIOLATION = 1
EXIT_USAGE = 2


def _get_git_failure() -> str | None:
    """Why git itself does not run here, else None (git runs; it could not parse the diff)."""
    try:
        probe = subprocess.run(  # nosec — list form, no shell=True
            ["git", "--version"],
            capture_output=True,
            text=True,
            check=False,
            timeout=_GIT_TIMEOUT_SECS,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"git --version failed to run: {type(exc).__name__}"
    if probe.returncode != 0:
        return f"git --version exited {probe.returncode}"
    return None


def _get_target_violation(paths: Sequence[str], expected: str, *, is_bound: bool) -> str | None:
    """Why the paths git names for a diff are not "the target and nothing else", else None.

    The one answer to that question. ``paths`` is every path of git's reading, in its order.

    - ``is_bound`` (the apply's reading, under the apply's own ``--directory``): the reading
      must be ``expected`` and nothing else. No path at all, a second path, a sibling, a quoted
      path and a summary line a caller put among the paths all fail it.
    - not bound (a stored diff's own header paths, before any directory is put in front): at
      most one path, whose last component is ``expected``. An empty path (a quoted-empty
      header) names no file; the basename gate's quoted-path correction rewrites it onto the
      target before storage.
    """
    if is_bound:
        if list(paths) != [expected]:
            return (
                f"git reads the patch as [{', '.join(paths)}], "
                f"not as a content edit of {expected} alone"
            )
        return None
    if len(paths) > 1:
        return f"diff touches {len(paths)} files"
    if paths and paths[0] and paths[0].rsplit("/", 1)[-1] != expected:
        return f"git reports the diff touches {paths[0]!r}"
    return None


def get_pinned_target_violation(
    diff: str,
    expected_path: str,
    *,
    directory: str,
    cwd: str,
    with_summary: bool = True,
) -> str | None:
    """Why git, reading ``diff`` as the apply reads it, does not see an edit of ``expected_path`` alone.

    The apply's header guards read the diff's header lines by their own rules; git reads them by
    its rules, and only git's reading decides which file the bytes land on. So this asks git:
    ``git -C cwd apply --recount --numstat --directory=<directory>`` (nothing is written), and
    hands every path it prints to _get_target_violation. ``with_summary`` adds ``--summary``,
    whose lines (create, delete, rename, copy, mode change: none is a content edit of the
    target) then stand among the paths and fail the answer.

    None for a diff git cannot parse under that reading: the apply itself fails on it the same
    way and reports it on its own route. An OSError or a timeout of the git call is the caller's
    to treat as a check that did not run.
    """
    command = ["git", "-C", cwd, "apply", "--recount", "--numstat"]
    if with_summary:
        command.append("--summary")
    result = subprocess.run(  # nosec — list form, no shell=True
        [*command, f"--directory={directory}", "-"],
        input=diff.encode("utf-8"),
        capture_output=True,
        check=False,
        timeout=_GIT_TIMEOUT_SECS,
    )
    if result.returncode != 0:
        return None
    lines = result.stdout.decode("utf-8", errors="replace").split("\n")
    # A numstat line is "added<TAB>removed<TAB>path"; a summary line has no tab and is kept whole.
    return _get_target_violation(
        [line.split("\t", 2)[-1] for line in lines if line], expected_path, is_bound=True
    )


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
    # Bytes in and out: the text layer would encode the diff in the locale's encoding, and a
    # locale that cannot spell a character of the diff would end the gate with an exception.
    result = None
    for extra in ((), ("--recount",)):
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                ["git", "apply", *extra, "--numstat", "--summary", "-"],
                input=payload.encode("utf-8"),
                capture_output=True,
                check=False,
                timeout=_GIT_TIMEOUT_SECS,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"git apply --numstat failed to run: {type(exc).__name__}"
        except UnicodeEncodeError:
            return "the diff is not text that UTF-8 can spell"
        if result.returncode == 0:
            break
    if result is None or result.returncode != 0:
        # Neither reading parsed. A git that does not run at all ends here too,
        # and that is not "no violation": every diff would pass this gate.
        return _get_git_failure()
    paths: list[str] = []
    for line in result.stdout.decode("utf-8", errors="replace").splitlines():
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
    return _get_target_violation(paths, target_name, is_bound=False)


def _read_diff_file(path: str) -> str:
    # Bytes, then a strict decode: a text read would fold a CRLF or a lone CR into "\n" and the
    # check would read another diff than the one the apply hands to git.
    return Path(path).read_bytes().decode("utf-8")


def main(argv: list[str]) -> int:
    """`shape TARGET_NAME DIFF_FILE` or `pin EXPECTED_PATH GIT_ROOT DIRECTORY DIFF_FILE`."""
    is_shape = len(argv) == 3 and argv[0] == "shape"
    is_pin = len(argv) == 5 and argv[0] == "pin"
    if not (is_shape or is_pin) or not all(argv[1:]):
        sys.stderr.write(
            "usage: diff_shape.py shape TARGET_NAME DIFF_FILE\n"
            "       diff_shape.py pin EXPECTED_PATH GIT_ROOT DIRECTORY DIFF_FILE\n"
        )
        return EXIT_USAGE
    try:
        diff = _read_diff_file(argv[-1])
    except UnicodeDecodeError:
        sys.stdout.write("the diff is not UTF-8 text")
        return EXIT_VIOLATION
    except OSError as exc:
        sys.stderr.write(f"diff_shape.py: cannot read the diff file: {type(exc).__name__}\n")
        return EXIT_USAGE
    if is_shape:
        violation = _get_diff_shape_violation(diff, argv[1])
    else:
        try:
            violation = get_pinned_target_violation(
                diff, argv[1], cwd=argv[2], directory=argv[3]
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            sys.stderr.write(f"diff_shape.py: git did not run: {type(exc).__name__}\n")
            return EXIT_USAGE
    if violation is None:
        return 0
    sys.stdout.write(violation)
    return EXIT_VIOLATION


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
