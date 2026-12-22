"""The repeat-apply cap's stamp and the monitor's reader of it stay one format.

``drop_apply_capped_patterns`` stamps ``APPLY_CAP_REASON_TEMPLATE`` onto a capped row's
``last_transition_reason``. The monitor finds that record again with
``APPLY_CAP_RECORD_PATTERN`` (monitor/src/server/improvement/suppression-causes.ts), also
when another reason was stamped over the row and the record sits later in the text. The
template owns the format; this suite runs the monitor's pattern over the template's own
output, so a reworded head fails here instead of emptying the monitor's count.

The pattern holds no backslash on purpose: its literal reads the same in TypeScript
source, in PostgreSQL's ``~`` and in Python's ``re``, so it is used here as it is written.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_apply_cap_record_pin.py -v
    python3 -m unittest autoagent.test.test_apply_cap_record_pin -v
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _anchor in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent"):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

from _learning_log_limits import LEARNING_LOG_REASON_MAX  # noqa: E402 — dir pinned above
import daemon_cycle as dc  # noqa: E402 — autoagent dir pinned above

_MONITOR_CAUSES = (
    _REPO_ROOT / "monitor" / "src" / "server" / "improvement" / "suppression-causes.ts"
)
_PATTERN_LITERAL = re.compile(r'APPLY_CAP_RECORD_PATTERN\s*=\s*"([^"\\]*)"')
_PREFIX_LITERAL = re.compile(r'APPLY_CAP_REASON_PREFIX\s*=\s*"([^"\\]*)"')

# Any other reason a row can open with: the record is read wherever it sits in the text.
_OTHER_REASON = "set aside by another rule — earlier record: "


def _read_literal(literal: re.Pattern[str]) -> str:
    found = literal.search(_MONITOR_CAUSES.read_text(encoding="utf-8"))
    if found is None:
        raise AssertionError(f"{literal.pattern!r} not found in {_MONITOR_CAUSES.name}")
    return found.group(1)


class TestApplyCapRecordPin(unittest.TestCase):
    """The monitor's record pattern reads the writer's stamp and nothing else it writes."""

    def setUp(self) -> None:
        self.record = re.compile(_read_literal(_PATTERN_LITERAL))

    def test_reads_the_counts_out_of_the_writers_stamp(self):
        for n, thr in ((3, 3), (11, 3), (50, 5)):
            with self.subTest(n=n, thr=thr):
                stamp = dc.APPLY_CAP_REASON_TEMPLATE.format(n=n, thr=thr)
                found = self.record.search(stamp[:LEARNING_LOG_REASON_MAX])
                self.assertIsNotNone(found, "the writer's own stamp is not recognised")
                self.assertEqual(found.start(), 0, "the stamp opens with its record")
                self.assertEqual((int(found.group(1)), int(found.group(2))), (n, thr))

    def test_reads_the_record_under_another_reason(self):
        stamp = dc.APPLY_CAP_REASON_TEMPLATE.format(n=7, thr=3)
        stored = (_OTHER_REASON + stamp)[:LEARNING_LOG_REASON_MAX]
        found = self.record.search(stored)
        self.assertIsNotNone(found, "the record is lost once another reason opens the text")
        self.assertEqual(found.start(), len(_OTHER_REASON))
        self.assertEqual((int(found.group(1)), int(found.group(2))), (7, 3))

    def test_no_other_stamp_of_the_daemon_reads_as_a_cap_record(self):
        others = {
            "reject-streak": dc.REJECT_STREAK_REASON_TEMPLATE.format(n=3, thr=3),
            "non-auto-fixable": dc.NON_AUTO_FIXABLE_REASON,
            "reverted": dc.REVERTED_SNOOZE_REASON,
        }
        for name, reason in others.items():
            with self.subTest(stamp=name):
                self.assertIsNone(self.record.search(reason))

    def test_the_stamp_still_opens_with_the_monitors_prefix(self):
        stamp = dc.APPLY_CAP_REASON_TEMPLATE.format(n=3, thr=3)
        self.assertTrue(stamp.startswith(_read_literal(_PREFIX_LITERAL)))


if __name__ == "__main__":
    unittest.main()
