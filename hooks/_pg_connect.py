# Connect tolerance of the hook database writers, in a stdlib-only module.
#
# Beside the writers rather than in one of them: each writer imports its own driver at
# module scope and exits without it, so a driver-free reader (a test) needs the numbers here.

from __future__ import annotations

import os
import stat
import sys
from collections.abc import MutableMapping, Sequence

# slow backend start ↔ hook stall; hung-postmaster worst case = 2 write connects + backoff + failure-record connect
CONNECT_TIMEOUT_SEC = 3
RETRY_BACKOFF_SEC = 0.5
# longest one hook write may stall the session on a hung database — far under the 600 s host default, as a hook runs on every event
HOOK_STALL_CEILING_SEC = 15

# Socket directory. Every writer connects host-less ("dbname=glass_atrium"), so libpq picks the
# directory: PGHOST when the process carries one, else the default compiled into the driver. The rule
# below is the python form of atrium_pg_socket_dir (scripts/lib/atrium-config.sh), handed to libpq as
# PGHOST when this module is imported, so each writer that imports it follows the same setting as the
# installer and the monitor:
#   1. PGHOST already set → untouched (libpq's own knob; a test harness points it at its own cluster)
#   2. GA_PG_SOCKET set → that directory
#   3. Linux → the first of /var/run/postgresql, /tmp holding a server socket
#   4. otherwise (macOS, or Linux with no server socket found) → untouched: the driver default applies
SOCKET_DIR_ENV = "GA_PG_SOCKET"
LINUX_SOCKET_CANDIDATES = ("/var/run/postgresql", "/tmp")
_SOCKET_FILE = ".s.PGSQL.5432"


def get_socket_dir(
    environ: MutableMapping[str, str] | None = None,
    platform: str | None = None,
    candidates: Sequence[str] = LINUX_SOCKET_CANDIDATES,
) -> str | None:
    """Return the socket directory to hand to libpq, or None to leave the driver default in force."""
    env = os.environ if environ is None else environ
    explicit = env.get(SOCKET_DIR_ENV)
    if explicit:
        return explicit
    if not (sys.platform if platform is None else platform).startswith("linux"):
        return None
    for directory in candidates:
        try:
            mode = os.stat(os.path.join(directory, _SOCKET_FILE)).st_mode
        except OSError:
            continue
        if stat.S_ISSOCK(mode):
            return directory
    return None


def apply_socket_dir(
    environ: MutableMapping[str, str] | None = None,
    platform: str | None = None,
    candidates: Sequence[str] = LINUX_SOCKET_CANDIDATES,
) -> None:
    """Set PGHOST to the resolved socket directory unless the process already carries a PGHOST."""
    env = os.environ if environ is None else environ
    if env.get("PGHOST"):
        return
    directory = get_socket_dir(env, platform, candidates)
    if directory:
        env["PGHOST"] = directory


apply_socket_dir()
