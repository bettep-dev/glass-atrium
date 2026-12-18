"""The canary files: the CANARY contract the hook shares (lease, size bounds, key rule, path
segments), the canary directory opened segment by segment without following a symlink, a canary
file's path, the files present, one file's bytes as the hook would accept them, and the removal of
entries by name through a descriptor on the directory. A fault is one WARN line under the calling
stage's area; no PG access lives here.

Split out of daemon_cycle.py, which imports the names it calls from here. The data root comes from
`ga_paths` in hooks/, which daemon_cycle.py puts on sys.path before it imports any part; imported
by itself, this part needs the hooks directory there. Nothing here reads a daemon_cycle global: a
test's patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. Writing a
canary file (the signed body, the clock) stays in daemon_cycle.py; the A/A void is in aa_void.py.
"""

from __future__ import annotations

import contextlib
import errno
import os
import re
import stat
import sys
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import ga_paths

from daemon_cycle_parts.aa_records import CanaryDirUnsafe, CanaryRemoval
from daemon_cycle_parts.stage_log import STAGE_AREA, _describe_fault, _warn_stage


# The per-agent canary files hooks/inject-scope-rules.sh reads at SubagentStart (set_canary_block).
CANARY = SimpleNamespace(
    # 2 daily intervals and a 4-hour start-time slack: one missed daily cycle keeps delivery; a file
    # left behind by a stopped daemon, or replayed from an earlier day, stops delivering within
    # 52 hours (under the hook's CANARY_MAX_LEASE_MINUTES bound)
    LEASE=timedelta(hours=52),
    # the A/A's pre-registered text: an empty canary, delivered as zero bytes
    AA_TEXT="",
    # = the hook's CANARY_FILE_MAX_BYTES: a larger file is refused, so never delivered
    FILE_MAX_BYTES=16384,
    # = the hook's CANARY_MAX_BYTES: a longer text is refused, so pre-registration refuses it too
    MAX_BYTES=1200,
    # hook_path_safe_key: every byte outside A-Za-z0-9_- dropped
    UNSAFE_KEY=re.compile(r"[^A-Za-z0-9_-]"),
    VOID_REASON="foreign-canary-hash",
    # path segments below the data root
    SEGMENTS=SimpleNamespace(
        # the hook's CANARY_DIR, each segment opened without following a symlink
        DIR=("learning", "canary"),
        # a void the ledger did not take, beside the daemon's other markers until a cycle records it
        # no .json suffix, as the other markers → outside the doctor's *.json cycle-report scan
        PENDING_VOID=("daemon-reports", ".aa-pending-void"),
    ),
)


def _get_canary_dir() -> Path:
    """The hook's CANARY_DIR: `${GA_DATA_ROOT:-$HOME/.glass-atrium}/data/learning/canary`."""
    return ga_paths.get_data_root().joinpath(*CANARY.SEGMENTS.DIR)


@contextlib.contextmanager
def _open_canary_dir(*, should_create: bool = False) -> Iterator[int]:
    fd = _get_canary_dir_fd(should_create=should_create)
    try:
        yield fd
    finally:
        os.close(fd)


def _get_canary_dir_fd(*, should_create: bool) -> int:
    """An open descriptor on the canary directory — the data root as configured, each segment
    below it opened without following a symlink, so a planted link never redirects a listing,
    removal or write. Raises FileNotFoundError when absent and not created, CanaryDirUnsafe when a
    segment is a symlink or not a directory, OSError on any other fault."""
    root = ga_paths.get_data_root()
    if should_create:
        root.mkdir(parents=True, exist_ok=True)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    for depth, segment in enumerate(CANARY.SEGMENTS.DIR, 1):
        try:
            child = _open_dir_segment(fd, segment, should_create=should_create)
        except OSError as exc:
            # macOS refuses a symlink opened O_DIRECTORY | O_NOFOLLOW with ENOTDIR, Linux with ELOOP
            if exc.errno not in (errno.ENOTDIR, errno.ELOOP):
                raise
            planted = root.joinpath(*CANARY.SEGMENTS.DIR[:depth])
            raise CanaryDirUnsafe(
                f"canary directory not a real directory: {planted} is a symlink or not a directory"
            ) from exc
        finally:
            os.close(fd)
        fd = child
    return fd


def _open_dir_segment(parent: int, segment: str, *, should_create: bool) -> int:
    if should_create:
        with contextlib.suppress(FileExistsError):
            os.mkdir(segment, dir_fd=parent)
    return os.open(segment, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)


def _get_canary_path(agent: str) -> Path:
    return _get_canary_dir() / f"{CANARY.UNSAFE_KEY.sub('', agent)}.json"


def _get_canary_files(area: str = STAGE_AREA.AA) -> list[Path]:
    """Every entry in the canary directory, any name or extension case — the hook decides delivery
    by an exact listed name, so the daemon lists by name too. Not listable, or not a real
    directory → WARN under `area`, the calling stage; none."""
    try:
        with _open_canary_dir() as dir_fd, os.scandir(dir_fd) as entries:
            # a real directory cannot be unlinked; a symlink to one can, and the hook refuses it
            names = sorted(
                entry.name for entry in entries if not entry.is_dir(follow_symlinks=False)
            )
    except FileNotFoundError:
        return []
    except CanaryDirUnsafe as exc:
        _warn_stage(area, str(exc), "no canary file is swept or removed")
        return []
    except OSError as exc:
        _warn_stage(
            area,
            f"canary directory not listed: {_describe_fault(exc)}",
            "no canary file is swept or removed; the next writing cycle retries",
        )
        return []
    canary_dir = _get_canary_dir()
    return [canary_dir / name for name in names]


def _read_canary_bytes(path: Path) -> bytes | None:
    """The file's bytes; None when the hook refuses it unread — a symlink, not a regular file,
    over its size bound, or no read. The open neither follows a symlink nor blocks on a FIFO, and
    a non-regular entry is never read."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return None
            raw = handle.read(CANARY.FILE_MAX_BYTES + 1)
    except OSError:
        return None
    return raw if len(raw) <= CANARY.FILE_MAX_BYTES else None


def _delete_canaries(paths: list[Path], reason: str, area: str = STAGE_AREA.AA) -> None:
    """Remove each canary entry by name through a descriptor on the canary directory; not a real
    directory → WARN, none removed. A fault is named under `area`, the calling stage."""
    if not paths:
        return
    try:
        with _open_canary_dir() as dir_fd:
            for path in paths:
                _delete_canary(dir_fd, path, CanaryRemoval(reason, area))
    except FileNotFoundError:
        return  # no canary directory → no entry to remove
    except CanaryDirUnsafe as exc:
        _warn_stage(area, str(exc), "no canary file is removed this cycle")
    except OSError as exc:
        _warn_stage(
            area,
            f"canary directory not opened: {_describe_fault(exc)}",
            "the next writing cycle retries",
        )


def _delete_canary(dir_fd: int, path: Path, removal: CanaryRemoval) -> None:
    try:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path.name, dir_fd=dir_fd)
    except OSError as exc:
        _warn_stage(
            removal.area,
            f"canary {path} not removed: {_describe_fault(exc)}",
            "the next writing cycle retries",
        )
        return
    sys.stderr.write(f"[daemon-cycle] INFO: canary {path} removed — {removal.reason}\n")
