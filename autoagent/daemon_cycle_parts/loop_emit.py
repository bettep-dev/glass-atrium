"""The call that hands one loop-event envelope to the PostgreSQL helper: the already-imported
write when pg_access bound it, else scripts/_pg_dual_write_daemon.py run as a subprocess, with the
helper's path and the subprocess timeout.

daemon_cycle.py reads every name here as an attribute of this module, at call time
(`loop_emit._invoke_pg_helper(envelope)`, `loop_emit.PG_DUAL_WRITE_HELPER`), and re-exports none of
them. So a test patches `loop_emit.X`, and that one patch reaches every caller.

Stdlib, paths.py and pg_access.py only. The helper path is built once at import from the home
directory paths.py read. Nothing here reads a daemon_cycle global. daemon_cycle.py imports this
module after pg_access, for the reason pg_access.py gives.
"""

from __future__ import annotations

import json
import subprocess
import sys

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.paths import HOME

# Loop events are a PG single sink (no JSONL append) — UPSERT core.autoagent_loop_events
# via direct module-import call into _pg_dual_write_daemon.py. Missing psycopg /
# helper import failure keeps the backward-compat subprocess fallback.
PG_DUAL_WRITE_HELPER = HOME / ".claude" / "scripts" / "_pg_dual_write_daemon.py"
# Helper-call timeout — subprocess-fallback path only (N/A for module-import path).
PG_HELPER_TIMEOUT_SEC = 10


def _invoke_pg_helper(envelope: dict[str, object]) -> bool:
    """Invoke the helper — module import first, subprocess fallback.

      - HAS_PG_LOOP_WRITE=True  → direct function call (no subprocess fork, ~100-170ms saved/envelope)
      - HAS_PG_LOOP_WRITE=False → subprocess call (psycopg-missing backward-compat)

    fail-loud-and-skip:
      - module-call exception → stderr log + False (never abort the cycle)
      - subprocess exception (timeout, FileNotFoundError, …) → stderr log + False
      - the helper records PG failures in hook_failures itself, so returncode is
        not a success signal → True means only that the call itself completed.
    """
    if pg_access.HAS_PG_LOOP_WRITE:
        return _invoke_pg_helper_module(envelope)
    return _invoke_pg_helper_subprocess(envelope)


def _invoke_pg_helper_module(envelope: dict[str, object]) -> bool:
    """Module-import path — call write_autoagent_loop_event directly.

    envelope shape: {"op": "write_autoagent_loop_event", "args": {...}}
    args maps 1:1 to the write_autoagent_loop_event(**kwargs) signature.
    """
    op = envelope.get("op")
    if op != "write_autoagent_loop_event":
        # emit_loop_events currently calls only write_autoagent_loop_event (defensive).
        sys.stderr.write(
            f"[daemon-cycle] WARN: module-import path unsupported op: {op}\n"
        )
        return False
    args = envelope.get("args", {})
    if not isinstance(args, dict):
        sys.stderr.write(
            f"[daemon-cycle] WARN: envelope.args not dict: {type(args).__name__}\n"
        )
        return False
    try:
        pg_access._pg_write_loop_event(**args)
        return True
    except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
        # Never abort the cycle — daemon status reporting must not break.
        sys.stderr.write(
            "[daemon-cycle] WARN: loop_event module call failed: "
            f"{type(exc).__name__}: {str(exc)[:160]}\n"
        )
        return False


def _invoke_pg_helper_subprocess(envelope: dict[str, object]) -> bool:
    """Subprocess fallback — backward-compat path on module-import failure.

    Same pattern as the _pg_push_autoagent_cycle.py peer — preserves
    fail-loud-and-skip in psycopg-missing environments.
    """
    try:
        subprocess.run(  # nosec — list form, no shell=True
            ["python3", str(PG_DUAL_WRITE_HELPER)],
            input=json.dumps(envelope),
            text=True,
            timeout=PG_HELPER_TIMEOUT_SEC,
            check=False,
        )
        return True
    except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as exc:
        # Never abort the cycle — daemon status reporting must not break.
        sys.stderr.write(
            "[daemon-cycle] WARN: loop_event helper subprocess failed: "
            f"{type(exc).__name__}: {str(exc)[:160]}\n"
        )
        return False
