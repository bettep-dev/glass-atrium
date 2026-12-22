"""The verdict backfill names a malformed cycle report once, not every cycle it stays unchanged.

``_get_report_backfill`` in ``autoagent/daemon_cycle_parts/cycle_verdicts.py`` reads every
horizon report whose date has no stored verdict, every cycle. A report that cannot be parsed
never gets a verdict and is read every cycle, so the backfill keeps a record of such reports in
the reports directory, keyed by file name and the sha256 of the bytes that failed to parse, to
name each one once.

Protected invariants:
(1) a malformed report is named on stderr in the cycle that first reads it, and recorded;
(2) while its bytes are unchanged it gets no line of its own — one INFO count line stands for
    all recorded reports;
(3) a new malformed report, and a recorded one whose bytes changed, are named again;
(4) a recorded report that became readable is read again and gives its verdict: the record
    decides only whether a failure is named, so it can never withhold a readable report;
(5) a report that cannot be read at all (an OS error) is named every cycle and never recorded,
    because the same file may be readable tomorrow;
(6) a lost or unusable record costs no verdict: the reports are named again and re-recorded,
    and an unusable record is replaced even when no report is malformed;
(7) the record is never listed as a report.

No database: the function reads and writes files under a temp reports directory.

Run: python3 -m unittest autoagent.test.test_cycle_verdict_malformed_reports -v
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

_AUTOAGENT_DIR = Path(__file__).resolve().parent.parent
if str(_AUTOAGENT_DIR) not in sys.path:
    sys.path.insert(0, str(_AUTOAGENT_DIR))

from daemon_cycle_parts import cycle_verdicts

_CYCLE_DATE = "2026-06-10"
_NEXT_CYCLE_DATE = "2026-06-11"
_NAMED = "unreadable or malformed, date left absent"


def _get_report_name(day: str) -> str:
    return f"autoagent-{day}.json"


class MalformedReportRecordTest(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.reports_dir = Path(scratch.name) / "daemon-reports"
        self.reports_dir.mkdir()
        self.record = self.reports_dir / cycle_verdicts.MALFORMED_REPORTS_RECORD

    def _write(self, day: str, body: str) -> Path:
        path = self.reports_dir / _get_report_name(day)
        path.write_text(body, encoding="utf-8")
        return path

    def _write_readable(self, day: str, status: str = "pending") -> Path:
        body = {"cycle_date": day, "patches": [{"status": status, "rationale": None}]}
        return self._write(day, json.dumps(body))

    def _backfill(
        self, cycle_date: str = _CYCLE_DATE, stored: frozenset[str] = frozenset()
    ) -> tuple[list[tuple[str, str]], str]:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            backfill = cycle_verdicts._get_report_backfill(
                self.reports_dir, cycle_date, set(stored)
            )
        return backfill, stderr.getvalue()

    def _get_recorded(self) -> dict[str, dict[str, str]]:
        return json.loads(self.record.read_text(encoding="utf-8"))["reports"]

    def test_a_malformed_report_is_named_once_then_skipped_while_unchanged(self) -> None:
        truncated = self._write("2026-06-05", "{")
        wrong_shape = self._write("2026-06-04", json.dumps({"patches": "rejected"}))
        self._write_readable("2026-06-07")

        first, first_err = self._backfill()
        second, second_err = self._backfill(_NEXT_CYCLE_DATE)

        self.assertEqual(first, [("2026-06-07", "breaks")])
        self.assertEqual(second, first)
        for path in (truncated, wrong_shape):
            with self.subTest(path.name):
                self.assertIn(f"WARN — report {path} {_NAMED}", first_err)
                self.assertNotIn(str(path), second_err)
        self.assertNotIn("WARN", second_err)
        self.assertIn("INFO — malformed reports: 0 named above", second_err)
        self.assertIn("2 recorded earlier and not named again", second_err)
        self.assertIn(str(self.record), second_err)
        self.assertEqual(
            sorted(self._get_recorded()),
            [_get_report_name("2026-06-04"), _get_report_name("2026-06-05")],
        )

    def test_a_new_malformed_report_is_named_beside_a_recorded_one(self) -> None:
        old = self._write("2026-06-05", "{")
        self._backfill()
        new = self._write("2026-06-09", "[]")

        _, err = self._backfill(_NEXT_CYCLE_DATE)

        self.assertIn(f"WARN — report {new} {_NAMED}", err)
        self.assertNotIn(str(old), err)
        self.assertIn("INFO — malformed reports: 1 named above", err)
        self.assertIn("1 recorded earlier and not named again", err)

    def test_a_recorded_report_whose_bytes_changed_is_named_again(self) -> None:
        path = self._write("2026-06-05", "{")
        self._backfill()
        self._write("2026-06-05", '{"patches": 7}')

        _, err = self._backfill(_NEXT_CYCLE_DATE)

        self.assertIn(f"WARN — report {path} {_NAMED}", err)
        self.assertIn("patches is not a list", err)

    def test_a_recorded_report_that_became_readable_is_read_again(self) -> None:
        self._write("2026-06-05", "{")
        self._backfill()
        self._write_readable("2026-06-05")

        backfill, err = self._backfill(_NEXT_CYCLE_DATE)

        self.assertEqual(backfill, [("2026-06-05", "breaks")])
        self.assertNotIn("WARN", err)
        self.assertNotIn("malformed reports", err)
        self.assertEqual(self._get_recorded(), {})

    def test_a_record_entry_never_withholds_a_report_the_reader_accepts(self) -> None:
        # the same bytes the record holds, read by a reader that takes them
        path = self._write_readable("2026-06-05")
        entry = {"sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "error": "probe"}
        self.record.write_text(json.dumps({"reports": {path.name: entry}}), encoding="utf-8")

        backfill, err = self._backfill()

        self.assertEqual(backfill, [("2026-06-05", "breaks")])
        self.assertEqual(err, "")
        self.assertEqual(self._get_recorded(), {})

    def test_a_report_that_cannot_be_read_is_named_every_cycle_and_never_recorded(
        self,
    ) -> None:
        # a directory under a report's name: reading it raises an OS error for any user
        unreadable = self.reports_dir / _get_report_name("2026-06-05")
        unreadable.mkdir()

        _, first_err = self._backfill()
        _, second_err = self._backfill(_NEXT_CYCLE_DATE)

        for err in (first_err, second_err):
            self.assertIn(f"WARN — report {unreadable} {_NAMED}", err)
            self.assertNotIn("malformed reports", err)
        self.assertFalse(self.record.exists())

    def test_the_record_keeps_the_parse_error_and_the_cycle_that_named_it(self) -> None:
        self._write("2026-06-05", json.dumps({"patches": [["rejected"]]}))

        self._backfill()
        self._backfill(_NEXT_CYCLE_DATE)

        entry = self._get_recorded()[_get_report_name("2026-06-05")]
        self.assertEqual(entry["recorded_on"], _CYCLE_DATE)
        self.assertEqual(entry["error"], "ValueError: a patch is not an object")
        self.assertRegex(entry["sha256"], r"^[0-9a-f]{64}$")

    def test_a_removed_or_stored_report_leaves_the_record(self) -> None:
        removed = self._write("2026-06-05", "{")
        self._write("2026-06-04", "{")
        self._backfill()
        removed.unlink()

        self._backfill(_NEXT_CYCLE_DATE, stored=frozenset({"2026-06-04"}))

        self.assertEqual(self._get_recorded(), {})

    def test_an_unusable_record_is_named_and_the_reports_are_named_again(self) -> None:
        path = self._write("2026-06-05", "{")
        self._backfill()
        for name, body in (("not JSON", "{"), ("wrong shape", '{"reports": []}')):
            with self.subTest(name):
                self.record.write_text(body, encoding="utf-8")

                _, err = self._backfill(_NEXT_CYCLE_DATE)

                self.assertIn(f"WARN — malformed-report record {self.record} unusable", err)
                self.assertIn(f"WARN — report {path} {_NAMED}", err)
                self.assertEqual(list(self._get_recorded()), [path.name])

    def test_an_unusable_record_with_no_malformed_report_is_named_once_and_replaced(self) -> None:
        self._write_readable("2026-06-07")
        for name, body in (("empty", ""), ("not JSON", "{"), ("wrong shape", '{"reports": []}')):
            with self.subTest(name):
                self.record.write_text(body, encoding="utf-8")

                _, first_err = self._backfill()
                _, second_err = self._backfill(_NEXT_CYCLE_DATE)

                self.assertIn(f"WARN — malformed-report record {self.record} unusable", first_err)
                self.assertEqual(second_err, "")
                self.assertEqual(self._get_recorded(), {})

    def test_a_record_that_cannot_be_written_is_named_and_the_report_is_named_again(
        self,
    ) -> None:
        path = self._write("2026-06-05", "{")
        # a directory where the record goes: the rename fails for any user
        self.record.mkdir()

        _, first_err = self._backfill()
        _, second_err = self._backfill(_NEXT_CYCLE_DATE)

        for err in (first_err, second_err):
            self.assertIn(f"WARN — report {path} {_NAMED}", err)
            self.assertIn(f"WARN — malformed-report record {self.record} not written", err)
            self.assertNotIn("INFO — malformed reports", err)
        self.assertEqual(
            [p.name for p in self.reports_dir.iterdir() if ".tmp." in p.name], []
        )

    def test_no_malformed_report_writes_no_record_and_no_line(self) -> None:
        self._write_readable("2026-06-07")

        backfill, err = self._backfill()

        self.assertEqual(backfill, [("2026-06-07", "breaks")])
        self.assertEqual(err, "")
        self.assertFalse(self.record.exists())

    def test_the_record_is_not_listed_as_a_report(self) -> None:
        self._write("2026-06-05", "{")
        self._backfill()

        listed = cycle_verdicts._get_horizon_reports(self.reports_dir, _NEXT_CYCLE_DATE)

        self.assertEqual([path.name for _day, path in listed], [_get_report_name("2026-06-05")])


if __name__ == "__main__":
    unittest.main()
