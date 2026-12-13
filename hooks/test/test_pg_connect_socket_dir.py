"""Socket-directory rule of the hook database writers (hooks/_pg_connect.py).

The writers connect host-less, so libpq picks the Unix-socket directory. `_pg_connect` hands
libpq the directory the installer resolved (GA_PG_SOCKET, else the Linux candidate that holds a
server socket) through PGHOST, and leaves the driver default alone everywhere else. Every row
passes its own environment mapping, platform and candidate list — nothing here reads the host's
real socket directories or mutates the process environment.

Run with either runner:
    uv run --with pytest pytest hooks/test/test_pg_connect_socket_dir.py -v
    python3 -m unittest hooks.test.test_pg_connect_socket_dir -v
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_HOOKS_DIR = Path(__file__).resolve().parent.parent
if str(_HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(_HOOKS_DIR))

import _pg_connect  # noqa: E402 — sys.path insert immediately above

_SOCKET_NAME = ".s.PGSQL.5432"


class SocketDirRule(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name)
        self.first = base / "run-pg"
        self.second = base / "tmp-pg"
        self.first.mkdir()
        self.second.mkdir()
        self.candidates = (str(self.first), str(self.second))

    def _serve(self, directory: Path) -> None:
        # bound by a relative name from inside the directory: a long temp path would overflow sun_path
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        here = os.getcwd()
        os.chdir(directory)
        try:
            server.bind(_SOCKET_NAME)
        finally:
            os.chdir(here)

    def test_a_regular_file_named_like_the_socket_is_not_one(self) -> None:
        (self.first / _SOCKET_NAME).write_text("", encoding="utf-8")
        self.assertIsNone(_pg_connect.get_socket_dir({}, "linux", self.candidates))

    def test_explicit_setting_wins_on_every_platform(self) -> None:
        self._serve(self.first)
        for platform in ("linux", "darwin"):
            with self.subTest(platform=platform):
                got = _pg_connect.get_socket_dir(
                    {"GA_PG_SOCKET": "/opt/pg/run"}, platform, self.candidates
                )
                self.assertEqual(got, "/opt/pg/run")

    def test_macos_leaves_the_driver_default_in_force(self) -> None:
        self._serve(self.first)
        self.assertIsNone(_pg_connect.get_socket_dir({}, "darwin", self.candidates))

    def test_linux_follows_the_first_candidate_holding_a_socket(self) -> None:
        self._serve(self.second)
        self.assertEqual(
            _pg_connect.get_socket_dir({}, "linux", self.candidates), str(self.second)
        )
        self._serve(self.first)
        self.assertEqual(
            _pg_connect.get_socket_dir({}, "linux", self.candidates), str(self.first)
        )

    def test_linux_without_a_server_socket_leaves_the_driver_default(self) -> None:
        self.assertIsNone(_pg_connect.get_socket_dir({}, "linux", self.candidates))

    def test_apply_sets_pghost_from_the_rule(self) -> None:
        self._serve(self.second)
        env: dict[str, str] = {}
        _pg_connect.apply_socket_dir(env, "linux", self.candidates)
        self.assertEqual(env, {"PGHOST": str(self.second)})

    def test_apply_never_overrides_an_existing_pghost(self) -> None:
        self._serve(self.first)
        env = {"PGHOST": "/harness/socket", "GA_PG_SOCKET": "/opt/pg/run"}
        _pg_connect.apply_socket_dir(env, "linux", self.candidates)
        self.assertEqual(env["PGHOST"], "/harness/socket")

    def test_apply_is_a_no_op_when_the_rule_yields_nothing(self) -> None:
        env: dict[str, str] = {}
        _pg_connect.apply_socket_dir(env, "darwin", self.candidates)
        self.assertEqual(env, {})


class ImportHandsTheSettingToLibpq(unittest.TestCase):
    """A writer only imports the module, so the import itself has to carry the setting."""

    def _pghost_after_import(self, extra_env: dict[str, str]) -> str:
        env = {
            k: v for k, v in os.environ.items() if k not in ("PGHOST", "GA_PG_SOCKET")
        }
        env.update(extra_env)
        proc = subprocess.run(
            [
                sys.executable,
                "-c",
                "import os, sys; sys.path.insert(0, sys.argv[1]); import _pg_connect; "
                "print(os.environ.get('PGHOST', '<unset>'))",
                str(_HOOKS_DIR),
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        return proc.stdout.strip()

    def test_import_exports_the_explicit_setting(self) -> None:
        self.assertEqual(
            self._pghost_after_import({"GA_PG_SOCKET": "/opt/pg/run"}), "/opt/pg/run"
        )

    def test_import_keeps_a_pghost_the_process_already_carries(self) -> None:
        got = self._pghost_after_import(
            {"PGHOST": "/harness/socket", "GA_PG_SOCKET": "/opt/pg/run"}
        )
        self.assertEqual(got, "/harness/socket")


if __name__ == "__main__":
    unittest.main()
