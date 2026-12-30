"""What the cycle stage of the nightly wiki job does: count the backlog, sync the index, ask no model.

The stage writes two facts to the report: how many raw sources have no note (``true_backlog``) and
how the forced index sync went (``force_index_result``). It starts no model call. Raw sources that
share one address are named on stderr once, by the record the job's first step keeps too.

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

    def _run_cycle_cli(self) -> tuple[int, dict, list[list[str]]]:
        """Run the command line; return its status, the report and every command it started."""
        argv = ["--wiki-root", str(self.root / "wiki"), "--out", str(self.report)]
        argv += ["--sync-script", str(self.sync)]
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


class SharedAddressTest(unittest.TestCase):
    """Which clashes of one night the stage names, given what the told record holds."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.wiki = Path(tmp.name) / "wiki"
        (self.wiki / "raw").mkdir(parents=True)
        self.record = self.wiki / wdc.RECORD_RELPATH.COLLISION

    def _put_raws(self, address: str, *names: str) -> None:
        for name in names:
            (self.wiki / "raw" / name).write_text(
                f"---\nsource_url: https://example.test/{address}\n---\nBody.\n", encoding="utf-8"
            )

    def _run_night(self, *extra: str) -> tuple[int, list[str]]:
        """One run of the stage; return its status and the warnings it printed."""
        sync = self.wiki.parent / "sync.sh"
        sync.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        sync.chmod(0o755)
        argv = ["--wiki-root", str(self.wiki), "--out", str(self.wiki.parent / "report.json")]
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            status = wdc._main([*argv, "--sync-script", str(sync), *extra])
        return status, [line for line in stderr.getvalue().splitlines() if "WARN" in line]

    @staticmethod
    def _clash_line(address: str, raws: str) -> str:
        return (
            f"[wiki-daemon-cycle] WARN: new source_url collision — https://example.test/{address} "
            f"shared by raws {raws}; these raws are matched by source_raw or basename only"
        )

    def test_a_told_clash_is_silent_and_a_new_clash_or_a_new_raw_in_it_draws_one_line(self) -> None:
        self._put_raws("red", "red-a.md", "red-b.md")
        self.assertEqual(self._run_night(), (0, [self._clash_line("red", "red-a.md, red-b.md")]))
        self.assertEqual(self._run_night(), (0, []))

        self._put_raws("blue", "blue-a.md", "blue-b.md")
        self.assertEqual(self._run_night(), (0, [self._clash_line("blue", "blue-a.md, blue-b.md")]))

        self._put_raws("red", "red-c.md")
        self.assertEqual(
            self._run_night(), (0, [self._clash_line("red", "red-a.md, red-b.md, red-c.md")])
        )

    def test_a_clash_that_is_gone_leaves_the_record_so_its_return_is_named_again(self) -> None:
        self._put_raws("red", "red-a.md", "red-b.md")
        self._run_night()

        (self.wiki / "raw" / "red-b.md").unlink()
        self.assertEqual(self._run_night(), (0, []))
        self.assertNotIn("red", self.record.read_text(encoding="utf-8"))

        self._put_raws("red", "red-b.md")
        self.assertEqual(self._run_night(), (0, [self._clash_line("red", "red-a.md, red-b.md")]))

    def test_a_dry_run_names_a_new_clash_and_records_nothing(self) -> None:
        self._put_raws("red", "red-a.md", "red-b.md")

        for flag in ("--dry-run", "--skip-sync"):
            with self.subTest(flag=flag):
                status, warnings = self._run_night(flag)
                self.assertEqual((status, len(warnings)), (0, 1))
                self.assertFalse(self.record.parent.exists())

    def test_a_record_that_cannot_be_written_is_a_warning_and_the_stage_passes(self) -> None:
        self._put_raws("red", "red-a.md", "red-b.md")
        self.record.mkdir(parents=True)  # a folder where the record belongs

        status, warnings = self._run_night()

        self.assertEqual((status, len(warnings)), (0, 2))
        self.assertIn(f"could not be written ({self.record})", warnings[1])
        self.assertEqual(list(self.record.parent.iterdir()), [self.record], "a temp file is left")


if __name__ == "__main__":
    unittest.main()
