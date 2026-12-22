"""What the cycle stage of the nightly wiki job does: count the backlog, sync the index, ask no model.

The stage used to ask the model for a compile proposal for every raw source left without a note
and sort the answers. No stage read them, so the calls bought nothing. The stage now writes two
facts to the report: how many raw sources have no note (``true_backlog``) and how the forced index
sync went (``force_index_result``).

Runs under either runner:
    python3 -m pytest scripts/test/test_wiki_cycle_report.py -v
    python3 -m unittest scripts.test.test_wiki_cycle_report -v
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
if str(_SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_ROOT))

import wiki_daemon_cycle as wdc  # noqa: E402

_LEFTOVER_RAWS = ("first-source", "second-source", "third-source")


class CycleReportTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        raw_dir = self.root / "wiki" / "raw"
        raw_dir.mkdir(parents=True)
        (self.root / "wiki" / "notes").mkdir()
        for slug in _LEFTOVER_RAWS:
            (raw_dir / f"{slug}.md").write_text(f"---\ntitle: {slug}\n---\nBody.\n", encoding="utf-8")
        self.sync = self.root / "sync.sh"
        self.sync.write_text('#!/bin/sh\n[ "$1" = "--force-index" ] || exit 9\n', encoding="utf-8")
        self.sync.chmod(0o755)
        self.report = self.root / "report.json"

    def _run_cycle_cli(self, *extra: str) -> tuple[int, dict, list[list[str]]]:
        """Run the command line; return its status, the report and every command it started."""
        argv = ["--wiki-root", str(self.root / "wiki"), "--out", str(self.report)]
        argv += ["--sync-script", str(self.sync), *extra]
        with (
            mock.patch.object(wdc.subprocess, "run", wraps=wdc.subprocess.run) as started,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            status = wdc._main(argv)
        commands = [list(call.args[0]) for call in started.call_args_list]
        return status, json.loads(self.report.read_text(encoding="utf-8")), commands

    def test_the_stage_starts_the_index_sync_and_no_model_call(self) -> None:
        status, _, commands = self._run_cycle_cli()

        self.assertEqual(status, 0)
        self.assertEqual(commands, [[str(self.sync), "--force-index"]])

    def test_the_report_holds_the_backlog_count_and_the_sync_outcome_only(self) -> None:
        _, report, _ = self._run_cycle_cli()

        self.assertEqual(
            sorted(report), ["cycle_date", "force_index_result", "generated_at", "true_backlog"]
        )
        self.assertEqual(report["true_backlog"], len(_LEFTOVER_RAWS))
        self.assertEqual(
            (report["force_index_result"]["mode"], report["force_index_result"]["exit_code"]),
            ("real", 0),
        )

    def test_the_no_effect_switches_are_accepted_with_any_value_and_change_nothing(self) -> None:
        rows = {
            "both switches": ("--limit", "1", "--skip-haiku"),
            "a limit that is not a number": ("--limit", "many"),
            "a limit with no value": ("--limit",),
        }
        for name, switches in rows.items():
            with self.subTest(name):
                status, report, commands = self._run_cycle_cli(*switches)

                self.assertEqual(status, 0)
                self.assertEqual(commands, [[str(self.sync), "--force-index"]])
                self.assertEqual(report["true_backlog"], len(_LEFTOVER_RAWS))


if __name__ == "__main__":
    unittest.main()
