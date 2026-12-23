#!/usr/bin/env python3
"""The dead-signal line of learning-aggregator.py names the step it asks for.

``_warn_dead_signals`` reports every trigger signal with no occurrence in the batch. A rare or
unused value, a value held only by rows the run sets aside, and a writer that stopped give the
same line, so the line names the step that tells them apart and the writer of each signal.

Protected invariants:
(1) the line keeps its lead and still lists exactly the signals with no occurrence;
(2) it names a step: the count separates set-aside rows from the rest, and a writer is judged
    by its recent output, never by how often one value occurs;
(3) it names the writer of each listed signal, and of no signal that did occur;
(4) every trigger signal has a writer entry, so a new signal cannot be listed without one;
(5) each entry names output that shows its writer works, and never a value stored by default;
(6) no signal is dropped from the check.

The check is called directly with the PG flag set, so no database and no psycopg is needed.

Run: python3 -m unittest hooks.test.test_dead_signal_step -v
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import sys
import unittest
from pathlib import Path
from types import ModuleType
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HOOKS_DIR = _REPO_ROOT / "hooks"
for _path in (_REPO_ROOT / "autoagent", _HOOKS_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import _outcome_signal as sig
from daemon_cycle_parts.dwc_share_watch import DWC_SHARE_WRITER_CHANNELS

_LEAD = "[learning-aggregator] WARN: dead trigger signals — 0 occurrences across"
_GRADER = "grader_verdict=verified_fail"
_FAIL = "result=fail"


def _load_aggregator() -> ModuleType:
    """learning-aggregator.py under its dashed name; main() is guarded, so nothing runs."""
    spec = importlib.util.spec_from_file_location(
        "learning_aggregator_dead_signal_probe", _HOOKS_DIR / "learning-aggregator.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stderr(io.StringIO()):
        spec.loader.exec_module(module)
    return module


agg = _load_aggregator()


class DeadSignalStepTest(unittest.TestCase):
    def _warn(self, live: tuple[str, ...], sample: int = 250) -> str:
        counts = {name: 3 for name in live}
        stderr = io.StringIO()
        with (
            mock.patch.object(agg, "HAS_PG_DUALWRITE", True),
            contextlib.redirect_stderr(stderr),
        ):
            agg._warn_dead_signals(counts, sample)
        return stderr.getvalue()

    def _get_live_without(self, *dead: str) -> tuple[str, ...]:
        return tuple(name for name in sig.NEGATIVE_SIGNAL_NAMES if name not in dead)

    def test_the_line_keeps_its_lead_and_lists_the_signals_with_no_occurrence(self) -> None:
        text = self._warn(self._get_live_without(_FAIL, _GRADER))

        self.assertEqual(len(text.splitlines()), 1, text)
        self.assertIn(f"{_LEAD} 250 aggregated records: {_FAIL}, {_GRADER}", text)

    def test_the_line_names_the_count_and_judges_the_writer_by_its_recent_output(self) -> None:
        text = self._warn(self._get_live_without(_FAIL))

        self.assertIn("step: count each as a column value in core.outcomes", text)
        self.assertIn("the input filter or a trigger carve-out set them aside", text)
        self.assertIn(
            "Only older rows, or none: look for the writer's own output below in the last 7 days",
            text,
        )
        self.assertIn("Found: the value is rare or unused, no action", text)
        self.assertIn(
            "Not found: the writer stopped, never worked or had nothing to write, check it — ",
            text,
        )

    def test_the_grader_is_judged_by_a_verdict_it_never_stores_by_default(self) -> None:
        text = self._warn(self._get_live_without(_GRADER))

        self.assertIn("(its output: grader_verdict=verified_pass)", text)
        self.assertNotIn("unverified", text)

    def test_every_other_writer_is_judged_by_rows_that_carry_the_agents_own_block(self) -> None:
        for name in self._get_live_without(_GRADER):
            with self.subTest(name):
                _, _, output = agg._SIGNAL_WRITERS[name].partition("(its output: ")
                listed = output.rstrip(")").removeprefix("attribution_source=").split(" or ")
                self.assertEqual(sorted(listed), sorted(DWC_SHARE_WRITER_CHANNELS))

    def test_the_line_names_the_writer_of_each_listed_signal_and_of_no_other(self) -> None:
        text = self._warn(self._get_live_without(_FAIL, _GRADER))

        self.assertIn(f"{_FAIL} ← {agg._SIGNAL_WRITERS[_FAIL]}", text)
        self.assertIn(f"{_GRADER} ← {agg._SIGNAL_WRITERS[_GRADER]}", text)
        self.assertIn("hooks/lib/code-based-grader.sh", text)
        for name in self._get_live_without(_FAIL, _GRADER):
            with self.subTest(name):
                self.assertNotIn(name, text)

    def test_every_trigger_signal_has_a_writer_and_each_names_a_file_that_exists(self) -> None:
        self.assertEqual(sorted(agg._SIGNAL_WRITERS), sorted(sig.NEGATIVE_SIGNAL_NAMES))
        for name, writer in agg._SIGNAL_WRITERS.items():
            with self.subTest(name):
                paths = [word.strip("(),;") for word in writer.split() if word.startswith("hooks/")]
                self.assertTrue(paths, f"{name}: no hooks/ path in {writer!r}")
                for path in paths:
                    self.assertTrue((_REPO_ROOT / path).is_file(), path)

    def test_no_signal_is_dropped_from_the_check(self) -> None:
        text = self._warn(())

        for name in sig.NEGATIVE_SIGNAL_NAMES:
            with self.subTest(name):
                self.assertIn(name, text)

    def test_a_batch_with_every_signal_live_or_below_the_sample_floor_prints_nothing(
        self,
    ) -> None:
        self.assertEqual(self._warn(tuple(sig.NEGATIVE_SIGNAL_NAMES)), "")
        self.assertEqual(self._warn((), sample=agg.DEAD_SIGNAL_MIN_SAMPLE - 1), "")


if __name__ == "__main__":
    unittest.main()
