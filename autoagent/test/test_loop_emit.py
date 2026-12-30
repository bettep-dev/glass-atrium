"""The loop-event call on a host where the PostgreSQL helper does not import: the helper beside the
loop runs as a program, and only its exit status 0 counts as a stored event.

Each helper here is a stand-in program in a temp directory; the shipped one is never started, so no
row reaches a database.

Run with either runner:
    python3 -m unittest autoagent.test.test_loop_emit -v
    uv run --with pytest pytest autoagent/test/test_loop_emit.py -v
"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _anchor in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent"):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import daemon_cycle as dc  # noqa: E402 — autoagent dir pinned above

_ENVELOPE = {
    "op": "write_autoagent_loop_event",
    "args": {
        "event_ts": "2026-12-28T03:15:42.108731+00:00",
        "agent": "daemon-cycle",
        "eval_result": "auth-outage",
        "changes_added": 0,
        "changes_removed": 0,
        "rice": None,
        "subject": None,
    },
}

# Reads the envelope and prints an elapsed-ms token, as the shipped helper does.
_STAND_IN = """import json
import sys

assert json.load(sys.stdin)["op"] == "write_autoagent_loop_event"
print(12)
sys.exit({status})
"""


class HelperProgramTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        for patcher in (
            mock.patch.object(dc.pg_access, "HAS_PG_LOOP_WRITE", False),
            # no interpreter on PATH → only the running one can start the helper
            mock.patch.dict(os.environ, {"PATH": str(self.directory)}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _put_helper(self, status: int) -> Path:
        helper = self.directory / f"helper-{status}.py"
        helper.write_text(_STAND_IN.format(status=status), encoding="utf-8")
        return helper

    def _invoke(self, helper: Path) -> tuple[bool, str]:
        captured = io.StringIO()
        with (
            mock.patch.object(dc.loop_emit, "PG_DUAL_WRITE_HELPER", helper),
            contextlib.redirect_stderr(captured),
        ):
            return dc.loop_emit._invoke_pg_helper(_ENVELOPE), captured.getvalue()

    def test_only_exit_status_0_counts_as_stored_and_any_other_is_named(self) -> None:
        rows = (
            ("no helper file", self.directory / "absent.py", "exited 2"),
            ("write failed", self._put_helper(4), "exited 4"),
            ("driver absent", self._put_helper(5), "exited 5"),
            ("stored", self._put_helper(0), None),
        )
        for name, helper, named in rows:
            with self.subTest(name):
                is_stored, stderr = self._invoke(helper)
                self.assertEqual(is_stored, named is None)
                self.assertIn(named or "", stderr)
                self.assertEqual("WARN" in stderr, named is not None, stderr)

    def test_the_program_is_the_helper_of_the_tree_the_loop_runs_from(self) -> None:
        helper = dc.loop_emit.PG_DUAL_WRITE_HELPER
        self.assertEqual(helper, _REPO_ROOT / "scripts" / "_pg_dual_write_daemon.py")
        self.assertTrue(helper.is_file(), f"{helper} is not a file")

    def test_the_helpers_own_output_stays_off_the_cycles_stdout(self) -> None:
        helper = self._put_helper(0)
        sys.stdout.flush()
        saved = os.dup(1)
        with tempfile.TemporaryFile() as sink:
            os.dup2(sink.fileno(), 1)
            try:
                is_stored, _ = self._invoke(helper)
            finally:
                os.dup2(saved, 1)
                os.close(saved)
            sink.seek(0)
            self.assertEqual((is_stored, sink.read()), (True, b""))


if __name__ == "__main__":
    unittest.main()
