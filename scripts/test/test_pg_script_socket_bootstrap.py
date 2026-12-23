"""The two scripts/ PG helpers apply the socket-directory setting before they import their driver.

`_pg_archive_rotate.py` and `_pg_dual_write_daemon.py` each open with the same few lines: put the
sibling `hooks/` directory on the import path and import `_pg_connect`, which hands the
socket-directory setting to libpq as PGHOST. The lines are repeated on purpose (they are what makes
a shared module importable from the file's own location), so this suite holds both copies to the
one behaviour: whichever way the file is loaded, and from any working directory, the setting
arrives, and a PGHOST the process already carries is left alone.

Each case loads the real file by path in a subprocess with a curated environment. No driver and no
database is needed: the setting is applied before the driver import, and the probe reads PGHOST
after a load that may end in the file's own "driver absent" exit.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
_HELPERS = ("_pg_archive_rotate.py", "_pg_dual_write_daemon.py")
_TIMEOUT_S = 30

_PROBE = """
import importlib.util
import os
import sys

spec = importlib.util.spec_from_file_location("socket_bootstrap_probe", sys.argv[1])
module = importlib.util.module_from_spec(spec)
try:
    spec.loader.exec_module(module)
except (ImportError, SystemExit):
    pass
print(os.environ.get("PGHOST", ""))
"""


def _get_pghost_after_load(helper: str, cwd: Path, env: dict[str, str]) -> str:
    done = subprocess.run(
        [sys.executable, "-I", "-c", _PROBE, str(_SCRIPTS_ROOT / helper)],
        cwd=cwd,
        env={"PATH": "/usr/bin:/bin", **env},
        capture_output=True,
        text=True,
        timeout=_TIMEOUT_S,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


@pytest.mark.parametrize("helper", _HELPERS)
def test_socket_setting_reaches_libpq_however_the_file_is_loaded(
    helper: str, tmp_path: Path
) -> None:
    got = _get_pghost_after_load(helper, tmp_path, {"GA_PG_SOCKET": "/opt/pg/run"})
    assert got == "/opt/pg/run"


@pytest.mark.parametrize("helper", _HELPERS)
def test_a_pghost_the_process_carries_is_left_alone(
    helper: str, tmp_path: Path
) -> None:
    got = _get_pghost_after_load(
        helper, tmp_path, {"GA_PG_SOCKET": "/opt/pg/run", "PGHOST": "/already/set"}
    )
    assert got == "/already/set"
