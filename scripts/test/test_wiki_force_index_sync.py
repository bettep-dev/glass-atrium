"""The cycle's forced index sync: where the sync script is found, and what a sync that did not run means.

The second nightly step runs ``wiki-sync.sh --force-index`` once per cycle so that hand edits and
new raw sources reach the search index on a night with nothing to compile. Two things are held here:

* the default script path is the ``wiki-sync.sh`` that ships beside the module, which
  ``manifest.json`` lists as an executable file;
* a sync that could not start, timed out or exited non-zero fails the cycle stage: the report is
  still written, and the command line returns a non-zero status the stage runner logs. A sync that
  only left out the database mirror is called partial, not failed.

Runs under either runner:
    python3 -m pytest scripts/test/test_wiki_force_index_sync.py -v
    python3 -m unittest scripts.test.test_wiki_force_index_sync -v
"""

from __future__ import annotations

import contextlib
import functools
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
if str(_SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_ROOT))

import wiki_daemon_cycle as wdc  # noqa: E402

_REPO_ROOT = _SCRIPTS_ROOT.parent


class DefaultSyncScriptTest(unittest.TestCase):
    def test_default_is_the_script_beside_the_module(self) -> None:
        self.assertEqual(wdc.DEFAULT_SYNC_SCRIPT, _SCRIPTS_ROOT / "wiki-sync.sh")
        self.assertTrue(wdc.DEFAULT_SYNC_SCRIPT.is_file())

    def test_default_is_shipped_as_an_executable_file(self) -> None:
        manifest = json.loads((_REPO_ROOT / "manifest.json").read_text(encoding="utf-8"))
        shipped = wdc.DEFAULT_SYNC_SCRIPT.relative_to(_REPO_ROOT).as_posix()
        self.assertIn(shipped, manifest["files"])
        self.assertEqual(manifest["modes"][shipped], "755")


class SyncOutcomeTest(unittest.TestCase):
    """Drives the command line with a stand-in sync script and reads the report it writes."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "wiki").mkdir()
        self.report = self.root / "report.json"

    def _write_sync_script(self, body: str, mode: int = 0o755) -> Path:
        script = self.root / "sync.sh"
        script.write_text("#!/bin/sh\n" + body, encoding="utf-8")
        script.chmod(mode)
        return script

    def _run_cycle_cli(self, *extra: str) -> tuple[int, dict, str]:
        argv = ["--wiki-root", str(self.root / "wiki"), "--out", str(self.report)]
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            status = wdc._main([*argv, *extra])
        result = json.loads(self.report.read_text(encoding="utf-8"))["force_index_result"]
        return status, result, stderr.getvalue()

    def test_clean_sync_passes(self) -> None:
        script = self._write_sync_script('[ "$1" = "--force-index" ] || exit 9\n')
        status, result, _ = self._run_cycle_cli("--sync-script", str(script))
        self.assertEqual(status, 0)
        self.assertEqual((result["mode"], result["exit_code"]), ("real", 0))

    def test_missing_script_fails_the_stage_and_is_reported(self) -> None:
        absent = self.root / "absent.sh"
        status, result, stderr = self._run_cycle_cli("--sync-script", str(absent))
        self.assertEqual(status, wdc.EXIT_SYNC_FAILED)
        self.assertEqual(result["mode"], "skipped")
        self.assertIn(str(absent), result["stderr_tail"])
        self.assertIn(str(absent), stderr)

    def test_non_executable_script_fails_the_stage(self) -> None:
        script = self._write_sync_script("exit 0\n", mode=0o644)
        self.assertFalse(os.access(script, os.X_OK))
        status, result, _ = self._run_cycle_cli("--sync-script", str(script))
        self.assertEqual(status, wdc.EXIT_SYNC_FAILED)
        self.assertEqual(result["mode"], "skipped")

    def test_sync_that_exits_non_zero_fails_the_stage(self) -> None:
        script = self._write_sync_script("echo 'sync broke' >&2\nexit 7\n")
        status, result, stderr = self._run_cycle_cli("--sync-script", str(script))
        self.assertEqual(status, wdc.EXIT_SYNC_FAILED)
        self.assertEqual((result["mode"], result["exit_code"]), ("real", 7))
        self.assertIn("forced index sync failed: mode=real exit_code=7: sync broke", stderr)

    def test_sync_that_only_skipped_the_mirror_is_called_partial(self) -> None:
        owner = wdc.DEFAULT_SYNC_SCRIPT.read_text(encoding="utf-8")
        code = re.findall(r"^EXIT_MIRROR_SKIPPED = (\d+)$", owner, re.MULTILINE)
        self.assertEqual(len(code), 1, "wiki-sync.sh names its mirror-skipped exit status once")
        script = self._write_sync_script(f"echo 'nothing was mirrored' >&2\nexit {code[0]}\n")

        status, _, stderr = self._run_cycle_cli("--sync-script", str(script))

        self.assertEqual(status, wdc.EXIT_SYNC_FAILED)
        self.assertIn(
            f"forced index sync partial: mode=real exit_code={code[0]}: nothing was mirrored", stderr
        )
        self.assertNotIn("failed", stderr)

    def test_sync_that_outlasts_its_time_limit_fails_the_stage(self) -> None:
        script = self._write_sync_script("exec sleep 30\n")
        limited = functools.partial(wdc.run_force_index_sync, timeout_sec=1)
        with mock.patch.object(wdc, "run_force_index_sync", limited):
            status, result, stderr = self._run_cycle_cli("--sync-script", str(script))
        self.assertEqual(status, wdc.EXIT_SYNC_FAILED)
        self.assertEqual((result["mode"], result["exit_code"]), ("real", -1))
        self.assertIn("timeout after 1s", stderr)

    def test_sync_left_out_on_request_is_not_a_failure(self) -> None:
        status, result, _ = self._run_cycle_cli("--skip-sync")
        self.assertEqual(status, 0)
        self.assertEqual(result["mode"], "dry-run")


if __name__ == "__main__":
    unittest.main()
