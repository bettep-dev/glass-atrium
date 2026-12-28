"""The per-channel weekly done_with_concerns share watch: its thresholds, the alarm record and
the pure trailing-weeks comparison (the PG read and the alert emit stay in daemon_cycle.py).

Stdlib only, so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a
test's patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import NamedTuple


DWC_SHARE_ALARM_EVAL_RESULT = "dwc-share-regression"  # VARCHAR(32) verdict


# Writer-emitted provenance only — synthesized channels are DWC by construction.
DWC_SHARE_WRITER_CHANNELS = ("structuredoutput-completion", "hook-input")


DWC_SHARE_TRAILING_WEEKS = 4


DWC_SHARE_RELATIVE_MULTIPLE = 2.0


DWC_SHARE_ABSOLUTE_FLOOR = 0.25


# Per-week denominator floor, playing the role
# POST_APPLY_REGRESSION_MIN_POST_OBSERVATIONS plays in the sibling watch: a
# 1-row channel-week is a rate artifact, not a regression.
DWC_SHARE_MIN_WEEK_OBSERVATIONS = 5


# Trailing mean below which the doubling term is meaningless — 2x a near-zero
# baseline fires on noise, so only the absolute term applies down there.
DWC_SHARE_RELATIVE_MIN_BASELINE = 0.03


class DwcShareAlarm(NamedTuple):
    """One writer channel's weekly done_with_concerns share crossing a trigger."""

    channel: str
    week_start: datetime  # ISO-Monday bucket — the dedup key
    share: float
    baseline: float  # trailing-window mean, 0.0 when no week met the floor
    total: int
    dwc: int
    trigger: str  # "relative", "absolute", or "relative+absolute"


def _week_start(moment: datetime) -> datetime:
    """ISO-Monday midnight bucket, matching the tracking query's date_trunc('week')."""
    midnight = moment.replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight - timedelta(days=midnight.weekday())


def find_dwc_share_alarms(
    rows: list[dict] | None,
    *,
    now: datetime | None = None,
) -> tuple[DwcShareAlarm, ...]:
    """Writer channels whose current-week DWC share broke out of its own trend.

    Args:
        rows: outcome row dicts (attribution_source, record_ts, result), the
            shape _pg_read_outcomes_since returns.
        now: instant inside the week under test (injected by tests).

    Trigger: current-week share >= DWC_SHARE_RELATIVE_MULTIPLE x the trailing
    4-week mean, OR >= DWC_SHARE_ABSOLUTE_FLOOR. Both terms are denominator-
    guarded — a week below DWC_SHARE_MIN_WEEK_OBSERVATIONS is excluded from the
    current test and from the baseline, and the relative term needs a baseline
    of at least DWC_SHARE_RELATIVE_MIN_BASELINE. Weeks are cut in the reference's
    zone, whatever zone the database session gave a row. A naive record_ts borrows
    the reference tzinfo; a row without a record_ts cannot be bucketed and is skipped.
    """
    if not rows:
        return ()

    reference = now or datetime.now(timezone.utc)
    current_week = _week_start(reference)
    totals: dict[tuple[str, datetime], int] = {}
    concerned: dict[tuple[str, datetime], int] = {}
    for row in rows:
        channel = (row.get("attribution_source") or "").strip()
        if channel not in DWC_SHARE_WRITER_CHANNELS:
            continue
        record_ts = row.get("record_ts")
        if not isinstance(record_ts, datetime):
            continue
        if record_ts.tzinfo is None:
            record_ts = record_ts.replace(tzinfo=reference.tzinfo)
        else:
            record_ts = record_ts.astimezone(reference.tzinfo)
        key = (channel, _week_start(record_ts))
        totals[key] = totals.get(key, 0) + 1
        if (row.get("result") or "") == "done_with_concerns":
            concerned[key] = concerned.get(key, 0) + 1

    found: list[DwcShareAlarm] = []
    for channel in DWC_SHARE_WRITER_CHANNELS:
        total = totals.get((channel, current_week), 0)
        if total < DWC_SHARE_MIN_WEEK_OBSERVATIONS:
            continue
        dwc = concerned.get((channel, current_week), 0)
        share = dwc / total
        trailing: list[float] = []
        for weeks_back in range(1, DWC_SHARE_TRAILING_WEEKS + 1):
            past = (channel, current_week - timedelta(weeks=weeks_back))
            past_total = totals.get(past, 0)
            if past_total < DWC_SHARE_MIN_WEEK_OBSERVATIONS:
                continue
            trailing.append(concerned.get(past, 0) / past_total)
        baseline = sum(trailing) / len(trailing) if trailing else 0.0
        fired = [
            name
            for name, hit in (
                (
                    "relative",
                    baseline >= DWC_SHARE_RELATIVE_MIN_BASELINE
                    and share >= baseline * DWC_SHARE_RELATIVE_MULTIPLE,
                ),
                ("absolute", share >= DWC_SHARE_ABSOLUTE_FLOOR),
            )
            if hit
        ]
        if not fired:
            continue
        found.append(
            DwcShareAlarm(
                channel,
                current_week,
                share,
                baseline,
                total,
                dwc,
                "+".join(fired),
            )
        )
    return tuple(found)
