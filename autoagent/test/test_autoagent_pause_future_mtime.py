"""The update pause flag cannot suspend the daemon from the future.

``is_pause_active`` expires an abandoned flag by age (``now - mtime`` against the TTL).
An mtime AHEAD of the clock gives an age of 0 — clamped, never negative — so by age alone a
flag stamped years ahead reads as "fresh" on every cycle and suspends the daemon
indefinitely, with a log line that looks like an ordinary update in progress. The TTL
exists to rule out exactly that freeze, so a future mtime is judged on its own.

Pinned here:
  * an mtime beyond ``FUTURE_MTIME_TOLERANCE_SECS`` ahead is invalid: the flag is cleared,
    the predicate answers False (the daemon runs) and the log line says why;
  * skew inside the tolerance still reads as a fresh flag (the daemon suspends);
  * the existing answers hold: no flag → run, fresh flag → suspend, stale flag → cleared.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_autoagent_pause_future_mtime.py -v
    python3 -m unittest autoagent.test.test_autoagent_pause_future_mtime -v
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_LIB_DIR = _REPO_ROOT / "autoagent" / "lib"

if str(_LIB_DIR) not in sys.path:
    sys.path.insert(0, str(_LIB_DIR))

import autoagent_pause as ap  # noqa: E402

_TTL = 1800
_TEN_YEARS = 10 * 365 * 24 * 3600


class TestPauseFlagFutureMtime(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="pause-future-")
        self.addCleanup(self._tmp.cleanup)
        self.flag = Path(self._tmp.name) / ".update-state" / ap.PAUSE_FLAG_BASENAME
        ap.create_pause_flag(self.flag)
        self.log = io.StringIO()

    def _stamp(self, offset_secs: float) -> None:
        stamp = time.time() + offset_secs
        os.utime(self.flag, (stamp, stamp))

    def _is_active(self) -> bool:
        return ap.is_pause_active(self.flag, ttl_secs=_TTL, log=self.log)

    def test_a_flag_stamped_years_ahead_is_cleared_and_the_daemon_runs(self) -> None:
        self._stamp(_TEN_YEARS)

        self.assertFalse(self._is_active())
        self.assertFalse(self.flag.exists())
        self.assertIn("INVALID pause flag cleared", self.log.getvalue())
        self.assertIn("in the future", self.log.getvalue())

    def test_a_flag_just_past_the_tolerance_is_cleared(self) -> None:
        self._stamp(ap.FUTURE_MTIME_TOLERANCE_SECS + 60)

        self.assertFalse(self._is_active())
        self.assertFalse(self.flag.exists())

    def test_skew_inside_the_tolerance_still_reads_as_a_fresh_flag(self) -> None:
        self._stamp(ap.FUTURE_MTIME_TOLERANCE_SECS - 60)

        self.assertTrue(self._is_active())
        self.assertTrue(self.flag.exists())
        self.assertIn("active pause flag", self.log.getvalue())

    def test_the_future_reading_is_zero_for_a_past_mtime_and_none_without_a_flag(self) -> None:
        self._stamp(-300)
        self.assertEqual(ap.pause_flag_future_secs(self.flag), 0.0)
        self.flag.unlink()
        self.assertIsNone(ap.pause_flag_future_secs(self.flag))

    def test_a_fresh_flag_still_suspends_the_run(self) -> None:
        self.assertTrue(self._is_active())
        self.assertTrue(self.flag.exists())

    def test_a_stale_flag_is_still_cleared_by_the_ttl(self) -> None:
        self._stamp(-(_TTL + 600))

        self.assertFalse(self._is_active())
        self.assertFalse(self.flag.exists())
        self.assertIn("STALE pause flag cleared", self.log.getvalue())

    def test_no_flag_still_means_run(self) -> None:
        self.flag.unlink()

        self.assertFalse(self._is_active())
        self.assertEqual(self.log.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
