"""The cycle's clock: the one function that reads the current UTC time for the stages that
compare it with stored times.

daemon_cycle.py reads it as an attribute of this module, at call time
(`clock._get_utc_now()`), and does not re-export it. So a test patches `clock._get_utc_now`, and
that one patch reaches every caller, in daemon_cycle.py or in a part.

Stdlib only, so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global.
"""

from __future__ import annotations

from datetime import datetime, timezone


def _get_utc_now() -> datetime:
    return datetime.now(timezone.utc)
