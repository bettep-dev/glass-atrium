"""The connection-free process readings of the unadjudicated backfill's gates: the parse of a `ps`
listing into pid -> (ppid, args), this process's ancestor chain in it, the pid an apply lock's
pid file names, the first live cycle process outside that chain, and the backfill's stderr line.
Running `ps`, the order of the gates and the relabel itself stay in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on an
install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import os
from pathlib import Path
import sys


_UNADJUDICATED_BACKFILL_LOG = "[daemon-cycle] unadjudicated backfill"

_CYCLE_PROCESS_PATHS = ("autoagent/daemon-cycle.sh", "autoagent/daemon_cycle.py")


def _parse_process_listing(stdout: str) -> dict[int, tuple[int, str]] | None:
    listing: dict[int, tuple[int, str]] = {}
    for line in stdout.splitlines():
        if not line.strip():
            continue
        fields = line.split(None, 2)
        if len(fields) < 2 or not fields[0].isdigit() or not fields[1].isdigit():
            _write_backfill_line(f"deferred — ps listing unparseable: {line[:80]!r}")
            return None
        listing[int(fields[0])] = (int(fields[1]), fields[2] if len(fields) > 2 else "")
    return listing


def _get_ancestor_pids(listing: dict[int, tuple[int, str]]) -> set[int] | None:
    """This process and every ancestor the listing names; None when it lacks this process."""
    pid = os.getpid()
    if pid not in listing:
        return None
    chain: set[int] = set()
    while pid in listing and pid not in chain:
        chain.add(pid)
        pid = listing[pid][0]
    return chain


def _get_lock_holder_pid(pid_file: Path) -> int | None:
    try:
        text = pid_file.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return int(text) if text.isdigit() else None


def _find_live_cycle_pid(listing: dict[int, tuple[int, str]], ancestors: set[int]) -> int | None:
    for pid, (_ppid, args) in sorted(listing.items()):
        if pid not in ancestors and any(path in args for path in _CYCLE_PROCESS_PATHS):
            return pid
    return None


def _write_backfill_line(message: str) -> None:
    sys.stderr.write(f"{_UNADJUDICATED_BACKFILL_LOG}: {message}\n")
