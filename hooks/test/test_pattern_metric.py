#!/usr/bin/env python3
"""The shared per-pattern metric: pair windows, the sha256 spawn half and the occurrence floor.

The pure classes need no database; the aggregator leg drives ``learning-aggregator.py`` → ``main``
over fake PG seams. The ``*LivePg`` classes run their SQL on the ephemeral cluster of
``autoagent/test/live-pg-ephemeral.bats`` and skip anywhere else.

    python3 -m unittest -v test_pattern_metric   (cwd: hooks/test)
"""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import itertools
import json
import operator
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Iterable, Iterator
from datetime import datetime, timedelta, timezone, UTC
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import ClassVar
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HOOKS_DIR = _REPO_ROOT / "hooks"
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_AUTOAGENT_TEST_DIR = _AUTOAGENT_DIR / "test"
for _path in (_HOOKS_DIR, _AUTOAGENT_DIR, _AUTOAGENT_TEST_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import _outcome_signal as sig  # noqa: E402

try:
    import _pg_learning_dualwrite as pgdw  # noqa: E402
except ImportError as exc:  # psycopg absent → only the live class skips
    pgdw = None
    _IMPORT_ERROR = str(exc)
else:
    _IMPORT_ERROR = ""

_UTC = UTC
_NOW = datetime(2026, 10, 5, 6, 30, tzinfo=_UTC)
_DAY = timedelta(days=1)
_MINUTE = timedelta(minutes=1)
_TOOL_USE = "- **Tool use**: actual="  # track-outcome.sh TOOL_USE_LINE prefix
# (arm, salt_id, is_delivered, delivered_hash) as core.spawn_manifest stores a MANIFEST line
_SALT_ID = 4398046511107
_TREATED = (1, _SALT_ID, True, hashlib.sha256(b"canary text\n").hexdigest())
_CONTROL = (0, _SALT_ID, False, None)
_PRE_FIELD = (None, None, None, None)


def _get_exposure(spawn: sig.SpawnFacts) -> tuple[object, ...]:
    return (spawn.arm, spawn.salt_id, spawn.is_delivered, spawn.delivered_hash)


def _is_even_sha256(agent_id: str) -> bool:
    """Independent oracle for the floor half: even parity of sha256(agent_id)."""
    return int(hashlib.sha256(agent_id.encode("utf-8")).hexdigest(), 16) % 2 == 0


def _get_agent_ids(prefix: str, count: int, *, is_floor: bool) -> list[str]:
    ids: list[str] = []
    ordinal = 0
    while len(ids) < count:
        candidate = f"{prefix}-{ordinal}"
        ordinal += 1
        if _is_even_sha256(candidate) == is_floor:
            ids.append(candidate)
    return ids


def _get_spawn(
    agent_id: str | None,
    started_at: datetime,
    *,
    session_id: str | None = "session",
    overage_rows: int = 0,
    has_subagent_stop: bool = True,
    outcomes: tuple[dict[str, object], ...] = (),
    stopped_at: datetime | None = None,
    tool_use_actual: int | None = None,
) -> sig.SpawnFacts:
    return sig.SpawnFacts(
        agent_id=agent_id,
        session_id=session_id,
        started_at=started_at,
        overage_rows=overage_rows,
        has_subagent_stop=has_subagent_stop,
        outcomes=outcomes,
        stopped_at=stopped_at,
        tool_use_actual=tool_use_actual,
    )


def _get_window_spawns(
    prefix: str, start: datetime, *, events: int, quiet: int, session_prefix: str,
    is_floor: bool = True,
) -> list[sig.SpawnFacts]:
    """`events` overage spawns in distinct sessions, then `quiet` overage-free spawns."""
    spawns = [
        _get_spawn(
            agent_id, start + timedelta(hours=index), session_id=f"{session_prefix}-{index}",
            overage_rows=1,
        )
        for index, agent_id in enumerate(_get_agent_ids(f"{prefix}-event", events, is_floor=is_floor))
    ]
    spawns += [
        _get_spawn(agent_id, start + timedelta(hours=index), session_id=f"{session_prefix}-q{index}")
        for index, agent_id in enumerate(_get_agent_ids(f"{prefix}-quiet", quiet, is_floor=is_floor))
    ]
    return spawns


def _get_baseline_spawns(start: datetime, *, events: int, quiet: int) -> list[sig.SpawnFacts]:
    return _get_window_spawns("base", start, events=events, quiet=quiet, session_prefix="base")


def _get_passing_spawns(windows: sig.PairWindows) -> list[sig.SpawnFacts]:
    """Baseline rate 1/10, confirmation rate 5/10, five distinct event sessions per window."""
    return (
        _get_baseline_spawns(windows.start.detection - 20 * _DAY, events=1, quiet=9)
        + _get_window_spawns("det", windows.start.detection, events=5, quiet=0, session_prefix="d")
        + _get_window_spawns("conf", windows.start.confirmation, events=5, quiet=5, session_prefix="c")
    )


def _get_floor(
    spawns: Iterable[sig.SpawnFacts],
    windows: sig.PairWindows,
    *,
    metric_key: str = "budget_overage",
    provenance_start: datetime | None = None,
    evaluated_at: datetime = _NOW,
    redelegation_window: timedelta = timedelta(0),
) -> sig.FloorResult:
    start = windows.start.baseline if provenance_start is None else provenance_start
    return sig.get_floor_verdict(
        list(spawns), metric_key, windows, start, evaluated_at,
        redelegation_window=redelegation_window,
    )


class TestPairWindows(unittest.TestCase):
    """Windows are day-aligned on the most recent UTC midnight, whatever the caller's zone."""

    def test_windows_anchor_on_the_most_recent_utc_midnight(self) -> None:
        kst = timezone(timedelta(hours=9))
        rows = [
            ("mid-day UTC", datetime(2026, 10, 5, 6, 30, tzinfo=_UTC), datetime(2026, 10, 5, tzinfo=_UTC)),
            ("exactly midnight", datetime(2026, 10, 5, tzinfo=_UTC), datetime(2026, 10, 5, tzinfo=_UTC)),
            ("KST morning is the previous UTC day", datetime(2026, 10, 5, 8, 0, tzinfo=kst),
             datetime(2026, 10, 4, tzinfo=_UTC)),
        ]
        for name, now, midnight in rows:
            with self.subTest(name):
                windows = sig.get_pair_windows(now)
                self.assertEqual(windows.end, midnight)
                self.assertEqual(windows.start.confirmation, midnight - 7 * _DAY)
                self.assertEqual(windows.start.detection, midnight - 14 * _DAY)
                self.assertEqual(windows.start.baseline, midnight - 98 * _DAY)

    def test_a_naive_now_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            sig.get_pair_windows(datetime(2026, 10, 5, 6, 30))


class TestNewPairAnchor(unittest.TestCase):
    """A dormant row re-enters only on a pair whose detection starts at or after its transition."""

    def test_a_pair_is_new_only_when_detection_starts_at_or_after_the_transition(self) -> None:
        windows = sig.get_pair_windows(_NOW)
        rows = [
            ("transition one second after detection start", windows.start.detection + timedelta(seconds=1), False),
            ("transition at detection start", windows.start.detection, True),
            ("transition a day before detection start", windows.start.detection - _DAY, True),
        ]
        for name, transition_at, expected in rows:
            with self.subTest(name):
                self.assertIs(sig.is_new_pair(windows, transition_at), expected)


class TestSpawnHalf(unittest.TestCase):
    """The floor half is the sha256 parity of agent_id, stable across interpreter runs."""

    _IDS: ClassVar[list[str]] = [f"a{index:04x}e5c1" for index in range(64)]

    def test_the_half_matches_the_sha256_parity(self) -> None:
        for agent_id in self._IDS:
            self.assertIs(sig.is_floor_half(agent_id), _is_even_sha256(agent_id), agent_id)

    def test_the_half_is_identical_across_interpreter_runs_with_different_hash_seeds(self) -> None:
        script = (
            "import _outcome_signal as s, sys; "
            "print(''.join('1' if s.is_floor_half(i) else '0' for i in sys.argv[1:]))"
        )
        halves = []
        for seed in ("1", "4242"):
            env = {**os.environ, "PYTHONHASHSEED": seed}
            completed = subprocess.run(
                [sys.executable, "-c", script, *self._IDS],
                cwd=_HOOKS_DIR, env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            halves.append(completed.stdout.strip())
        self.assertEqual(halves[0], halves[1])
        self.assertIn("0", halves[0])
        self.assertIn("1", halves[0])


class TestMetricEvents(unittest.TestCase):
    """Which spawn is a metric event, read from daemon-recorded facts only."""

    def test_emit_failure_counts_a_non_writer_outcome_and_its_guardrail_a_missing_stop(self) -> None:
        # (emit_failure primary, no_subagent_stop guardrail)
        rows = [
            ("stop and a writer-emitted outcome", True, ("hook-input",), (False, False)),
            ("stop and no outcome row", True, (), (False, False)),
            ("killed: no SubagentStop, no outcome row", False, (), (False, True)),
            ("no SubagentStop, a writer-emitted outcome", False, ("hook-input",), (False, True)),
            ("no SubagentStop, a synthesized outcome", False, ("completion-synthesized",), (True, True)),
            ("synthesized outcome", True, ("completion-synthesized",), (True, False)),
            ("structuredoutput-derived outcome", True, ("structuredoutput-derived",), (True, False)),
            ("budget-truncation outcome", True, ("budget-truncation",), (True, False)),
            ("truncated_completion outcome", True, ("truncated_completion",), (True, False)),
            ("one writer and one synthesized outcome", True, ("hook-input", "completion-synthesized"),
             (True, False)),
        ]
        for name, has_stop, attributions, expected in rows:
            with self.subTest(name):
                spawn = _get_spawn(
                    "agent-x", _NOW, has_subagent_stop=has_stop,
                    outcomes=tuple({"attribution_source": source} for source in attributions),
                )
                self.assertEqual(
                    (sig.is_metric_event(spawn, "emit_failure"),
                     sig.is_metric_event(spawn, "no_subagent_stop")),
                    expected,
                )

    def test_a_spawn_with_three_overage_rows_counts_once(self) -> None:
        windows = sig.get_pair_windows(_NOW)
        single = _get_window_spawns("det", windows.start.detection, events=2, quiet=1, session_prefix="d")
        tripled = [
            _get_spawn(s.agent_id, s.started_at, session_id=s.session_id, overage_rows=s.overage_rows * 3)
            for s in single
        ]
        self.assertEqual(_get_floor(tripled, windows).detection, _get_floor(single, windows).detection)
        self.assertEqual(_get_floor(tripled, windows).detection.events, 2)

    def test_an_unknown_metric_key_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            sig.is_metric_event(_get_spawn("agent-x", _NOW), "verified_fail")


class TestSpawnExposure(unittest.TestCase):
    """A spawn's canary exposure facts: absent unless the MANIFEST line recorded them."""

    def test_a_spawn_built_without_exposure_facts_reads_them_as_unrecorded(self) -> None:
        spawn = sig.SpawnFacts("agent-x", "s", _NOW, 0, True, (), _NOW, 12)

        self.assertEqual(_get_exposure(spawn), _PRE_FIELD)


class TestOccurrenceFloor(unittest.TestCase):
    """The floor reads windows, counts distinct sessions and the floor half of the covered baseline."""

    def setUp(self) -> None:
        self.windows = sig.get_pair_windows(_NOW)
        self.passing = _get_passing_spawns(self.windows)

    def test_events_split_over_two_batches_pass_when_their_union_passes(self) -> None:
        baseline = [s for s in self.passing if s.started_at < self.windows.start.detection]
        detection = _get_window_spawns("det", self.windows.start.detection, events=5, quiet=0, session_prefix="d")
        confirmation = _get_window_spawns(
            "conf", self.windows.start.confirmation, events=5, quiet=5, session_prefix="c"
        )
        first_batch = baseline + detection[:3] + confirmation[:3]
        second_batch = baseline + detection[3:] + confirmation[3:]
        self.assertEqual(_get_floor(first_batch, self.windows).verdict, sig.VERDICT_FAIL)
        self.assertEqual(_get_floor(second_batch, self.windows).verdict, sig.VERDICT_FAIL)
        union = baseline + detection + confirmation
        self.assertEqual(_get_floor(union, self.windows).verdict, sig.VERDICT_PASS)

    def test_reference_half_baseline_rows_move_no_verdict(self) -> None:
        reference = [
            _get_spawn(agent_id, self.windows.start.detection - 10 * _DAY, overage_rows=1)
            for agent_id in _get_agent_ids("ref", 20, is_floor=False)
        ]
        self.assertEqual(
            _get_floor(self.passing + reference, self.windows), _get_floor(self.passing, self.windows)
        )

    def test_agent_emitted_fields_give_an_identical_metric(self) -> None:
        def get_variant(fields: dict[str, object]) -> list[sig.SpawnFacts]:
            return [
                _get_spawn(
                    s.agent_id, s.started_at, session_id=s.session_id, overage_rows=s.overage_rows,
                    has_subagent_stop=index % 3 != 0,
                    outcomes=({"attribution_source": "completion-synthesized" if index % 2 else "hook-input",
                               **fields},),
                )
                for index, s in enumerate(self.passing)
            ]

        emitted = {"result": "fail", "revision_count": 4, "evaluative_signal": -1, "directive_hint": "redo it"}
        neutral = {"result": "done", "revision_count": 0, "evaluative_signal": 1, "directive_hint": ""}
        for metric_key in sorted(sig.METRIC_KEYS):
            with self.subTest(metric_key):
                emitted_floor = _get_floor(get_variant(emitted), self.windows, metric_key=metric_key)
                self.assertEqual(
                    emitted_floor, _get_floor(get_variant(neutral), self.windows, metric_key=metric_key)
                )
                self.assertGreater(emitted_floor.detection.events, 0)

    def test_only_distinct_named_sessions_count_toward_the_five(self) -> None:
        rows = [
            ("two events in one session", ["s1", "s1", "s2", "s3", "s4"]),
            ("four named sessions and one NULL session", ["s1", "s2", "s3", "s4", None]),
        ]
        for name, sessions in rows:
            with self.subTest(name):
                detection = [
                    _get_spawn(agent_id, self.windows.start.detection + timedelta(hours=index),
                               session_id=session, overage_rows=1)
                    for index, (agent_id, session) in enumerate(
                        zip(_get_agent_ids("dup", 5, is_floor=True), sessions, strict=True)
                    )
                ]
                spawns = [s for s in self.passing if not s.agent_id.startswith("det-")] + detection
                floor = _get_floor(spawns, self.windows)
                self.assertEqual((floor.detection.events, floor.detection.sessions), (5, 4))
                self.assertEqual(floor.verdict, sig.VERDICT_FAIL)

    def test_only_a_confirmation_rate_above_the_baseline_rate_passes(self) -> None:
        before_confirmation = [s for s in self.passing if s.started_at < self.windows.start.confirmation]
        rows = [
            ("5/49 is above the baseline 1/10", 44, sig.VERDICT_PASS),
            ("5/50 equals the baseline 1/10", 45, sig.VERDICT_FAIL),
        ]
        for name, quiet, expected in rows:
            with self.subTest(name):
                confirmation = _get_window_spawns(
                    "conf", self.windows.start.confirmation, events=5, quiet=quiet, session_prefix="c"
                )
                floor = _get_floor(before_confirmation + confirmation, self.windows)
                self.assertEqual(floor.verdict, expected)

    def test_detection_and_confirmation_count_spawns_of_both_halves(self) -> None:
        before = _get_floor(self.passing, self.windows)
        rows = [
            ("reference-half spawns in detection", self.windows.start.detection, "detection"),
            ("reference-half spawns in confirmation", self.windows.start.confirmation, "confirmation"),
        ]
        for name, start, window in rows:
            with self.subTest(name):
                reference = _get_window_spawns(
                    "ref", start, events=2, quiet=1, session_prefix="r", is_floor=False
                )
                count = getattr(before, window)
                self.assertEqual(
                    getattr(_get_floor(self.passing + reference, self.windows), window),
                    sig.WindowCount(count.spawns + 3, count.events + 2, count.sessions + 2),
                )

    def test_covered_baseline_span_and_floor_half_gate_the_verdict(self) -> None:
        recent_floor = _get_baseline_spawns(self.windows.start.detection - 5 * _DAY, events=1, quiet=9)
        recent_reference = [
            _get_spawn(agent_id, self.windows.start.detection - 5 * _DAY)
            for agent_id in _get_agent_ids("ref", 10, is_floor=False)
        ]
        in_window = [s for s in self.passing if s.started_at >= self.windows.start.detection]
        rows = [
            ("27 covered days", 27, recent_floor, sig.VERDICT_INSUFFICIENT_BASELINE),
            ("28 covered days with a floor-half spawn", 28, recent_floor, sig.VERDICT_PASS),
            ("28 covered days, reference half only", 28, recent_reference, sig.VERDICT_INSUFFICIENT_BASELINE),
            ("28 covered days, empty baseline", 28, [], sig.VERDICT_INSUFFICIENT_BASELINE),
        ]
        for name, covered_days, baseline, expected in rows:
            with self.subTest(name):
                start = self.windows.start.detection - covered_days * _DAY
                floor = _get_floor(baseline + in_window, self.windows, provenance_start=start)
                self.assertEqual(floor.verdict, expected)

    def test_spawns_outside_the_windows_count_in_no_window(self) -> None:
        provenance_start = self.windows.start.baseline - 30 * _DAY
        rows = [
            ("floor-half spawns one second before the baseline start",
             self.windows.start.baseline - timedelta(seconds=1)),
            ("spawns at the confirmation end", self.windows.end),
            ("spawns an hour after the confirmation end", self.windows.end + timedelta(hours=1)),
        ]
        expected = _get_floor(self.passing, self.windows, provenance_start=provenance_start)
        for name, started_at in rows:
            with self.subTest(name):
                outside = [
                    _get_spawn(agent_id, started_at, session_id=f"o{index}", overage_rows=1)
                    for index, agent_id in enumerate(_get_agent_ids("out", 5, is_floor=True))
                ]
                floor = _get_floor(self.passing + outside, self.windows, provenance_start=provenance_start)
                self.assertEqual(floor, expected)

    def test_no_provenance_start_never_passes(self) -> None:
        floor = sig.get_floor_verdict(self.passing, "budget_overage", self.windows, None, _NOW)
        self.assertEqual(
            (floor.verdict, floor.cause),
            (sig.VERDICT_INSUFFICIENT_BASELINE, sig.FLOOR_CAUSE_BASELINE_COVERAGE),
        )

    def test_a_spawn_before_the_provenance_start_counts_on_neither_side(self) -> None:
        provenance_start = self.windows.start.detection - 40 * _DAY
        early = [
            _get_spawn(agent_id, provenance_start - timedelta(seconds=1), overage_rows=1)
            for agent_id in _get_agent_ids("early", 20, is_floor=True)
        ]
        self.assertEqual(
            _get_floor(self.passing + early, self.windows, provenance_start=provenance_start),
            _get_floor(self.passing, self.windows, provenance_start=provenance_start),
        )

    def test_null_agent_id_spawns_count_on_no_side_and_are_reported_unjoinable(self) -> None:
        unjoinable = [
            _get_spawn(None, self.windows.start.confirmation + timedelta(hours=index),
                       session_id=f"u{index}", overage_rows=1)
            for index in range(3)
        ]
        floor = _get_floor(self.passing + unjoinable, self.windows)
        self.assertEqual(floor.unjoinable, 3)
        self.assertEqual(floor._replace(unjoinable=0), _get_floor(self.passing, self.windows))

    def test_a_covered_verdict_names_the_first_rule_that_set_it(self) -> None:
        baseline = [s for s in self.passing if s.started_at < self.windows.start.detection]
        rows = [
            ("five sessions in each week, rate above the baseline", 5, 5, 5,
             sig.VERDICT_PASS, sig.FLOOR_CAUSE_PASSED),
            ("detection one session short", 4, 5, 5, sig.VERDICT_FAIL, sig.FLOOR_CAUSE_DETECTION),
            ("confirmation one session short", 5, 4, 4,
             sig.VERDICT_FAIL, sig.FLOOR_CAUSE_CONFIRMATION),
            ("both weeks one session short", 4, 4, 4, sig.VERDICT_FAIL, sig.FLOOR_CAUSE_BOTH_WEEKS),
            ("five sessions in each week, rate equal to the baseline", 5, 5, 45,
             sig.VERDICT_FAIL, sig.FLOOR_CAUSE_RATE),
        ]
        for name, detection_sessions, confirmation_sessions, quiet, verdict, cause in rows:
            with self.subTest(name):
                detection = _get_window_spawns(
                    "det", self.windows.start.detection, events=detection_sessions, quiet=0,
                    session_prefix="d",
                )
                confirmation = _get_window_spawns(
                    "conf", self.windows.start.confirmation, events=confirmation_sessions,
                    quiet=quiet, session_prefix="c",
                )
                floor = _get_floor(baseline + detection + confirmation, self.windows)
                self.assertEqual((floor.verdict, floor.cause), (verdict, cause))

    def test_an_insufficient_baseline_names_its_rule_ahead_of_a_short_week(self) -> None:
        recent_floor = _get_baseline_spawns(self.windows.start.detection - 5 * _DAY, events=1, quiet=9)
        short_weeks = _get_window_spawns(
            "det", self.windows.start.detection, events=2, quiet=0, session_prefix="d"
        )
        rows = [
            ("27 covered days", 27, recent_floor, sig.FLOOR_CAUSE_BASELINE_COVERAGE),
            ("28 covered days, no floor-half spawn", 28, [], sig.FLOOR_CAUSE_BASELINE_EMPTY),
        ]
        for name, covered_days, baseline, cause in rows:
            with self.subTest(name):
                start = self.windows.start.detection - covered_days * _DAY
                floor = _get_floor(baseline + short_weeks, self.windows, provenance_start=start)
                self.assertEqual(
                    (floor.verdict, floor.cause), (sig.VERDICT_INSUFFICIENT_BASELINE, cause)
                )


class TestPendingGrace(unittest.TestCase):
    """A spawn with no SubagentStop yet, started inside the grace before the evaluation instant,
    may still be running → pending under either metric key: counted on no side, reported apart.
    An older one was killed: counted, an emit_failure event only with a non-writer outcome."""

    def test_a_stopless_spawn_inside_the_grace_is_pending_and_an_older_one_is_counted(self) -> None:
        windows = sig.get_pair_windows(_NOW)
        evaluated_at = windows.end + timedelta(hours=2)
        passing = _get_passing_spawns(windows)
        synthesized = ({"attribution_source": "completion-synthesized"},)
        rows = [
            ("emit_failure, no SubagentStop, 5 h old → pending",
             "emit_failure", timedelta(hours=5), False, 0, (), (0, 0, 1)),
            ("emit_failure, killed, exactly 6 h old → counted, no event",
             "emit_failure", timedelta(hours=6), False, 0, (), (1, 0, 0)),
            ("emit_failure, killed, 7 h old → counted, no event",
             "emit_failure", timedelta(hours=7), False, 0, (), (1, 0, 0)),
            ("emit_failure, no SubagentStop, synthesized outcome, 7 h old → an event",
             "emit_failure", timedelta(hours=7), False, 0, synthesized, (1, 1, 0)),
            ("emit_failure, SubagentStop, 5 h old → counted, no event",
             "emit_failure", timedelta(hours=5), True, 0, (), (1, 0, 0)),
            ("budget_overage, no SubagentStop, overage row, 5 h old → pending",
             "budget_overage", timedelta(hours=5), False, 1, (), (0, 0, 1)),
            ("budget_overage, no SubagentStop, overage row, 7 h old → an event",
             "budget_overage", timedelta(hours=7), False, 1, (), (1, 1, 0)),
        ]
        agent_id = _get_agent_ids("grace", 1, is_floor=True)[0]
        for name, metric_key, age, has_stop, overage_rows, outcomes, (spawns, events, pending) in rows:
            with self.subTest(name):
                spawn = _get_spawn(
                    agent_id, evaluated_at - age, session_id="g", has_subagent_stop=has_stop,
                    overage_rows=overage_rows, outcomes=outcomes,
                )
                before = _get_floor(passing, windows, metric_key=metric_key, evaluated_at=evaluated_at)
                floor = _get_floor(
                    [*passing, spawn], windows, metric_key=metric_key, evaluated_at=evaluated_at
                )
                count = before.confirmation
                self.assertEqual(
                    (floor.confirmation, floor.pending),
                    (sig.WindowCount(count.spawns + spawns, count.events + events,
                                     count.sessions + events), pending),
                )


class TestTasks(unittest.TestCase):
    """A task = a spawn plus its re-delegated continuations; overage counts per task in its first
    spawn's arm and window, emit failure per spawn."""

    _WINDOW = timedelta(hours=1)

    def setUp(self) -> None:
        self.windows = sig.get_pair_windows(_NOW)

    def _get_task_spawns(self, first_at: datetime) -> list[sig.SpawnFacts]:
        """A floor-half first spawn stopped 50 min after `first_at`, then a reference-half
        continuation in the same session 5 min after that stop, which records the overage."""
        first = _get_agent_ids("task-first", 1, is_floor=True)[0]
        continuation = _get_agent_ids("task-cont", 1, is_floor=False)[0]
        stopped_at = first_at + 50 * _MINUTE
        continuation_at = stopped_at + 5 * _MINUTE
        return [
            _get_spawn(first, first_at, session_id="t", stopped_at=stopped_at),
            _get_spawn(
                continuation, continuation_at, session_id="t", overage_rows=1,
                stopped_at=continuation_at + 30 * _MINUTE,
            ),
        ]

    def test_a_redelegated_continuation_counts_once_in_its_first_spawns_arm(self) -> None:
        spawns = self._get_task_spawns(self.windows.start.detection - 10 * _DAY)
        task = _get_floor(spawns, self.windows, redelegation_window=self._WINDOW)
        per_spawn = _get_floor(spawns, self.windows, redelegation_window=timedelta(0))
        self.assertEqual(task.baseline, sig.WindowCount(1, 1, 1))
        self.assertEqual(per_spawn.baseline, sig.WindowCount(1, 0, 0))

    def test_a_continuation_across_a_window_edge_counts_in_its_first_spawns_window(self) -> None:
        spawns = self._get_task_spawns(self.windows.start.confirmation - 55 * _MINUTE)
        task = _get_floor(spawns, self.windows, redelegation_window=self._WINDOW)
        per_spawn = _get_floor(spawns, self.windows, redelegation_window=timedelta(0))
        self.assertEqual(
            (task.detection, task.confirmation),
            (sig.WindowCount(1, 1, 1), sig.WindowCount(0, 0, 0)),
        )
        self.assertEqual(
            (per_spawn.detection, per_spawn.confirmation),
            (sig.WindowCount(1, 0, 0), sig.WindowCount(1, 1, 1)),
        )

    def test_emit_failure_counts_each_spawn_of_a_task_and_a_killed_member_is_no_event(self) -> None:
        spawns = self._get_task_spawns(self.windows.start.confirmation + _DAY)
        spawns[1] = spawns[1]._replace(has_subagent_stop=False, stopped_at=None)
        emit = _get_floor(
            spawns, self.windows, metric_key="emit_failure", redelegation_window=self._WINDOW
        )
        overage = _get_floor(spawns, self.windows, redelegation_window=self._WINDOW)
        self.assertEqual(emit.confirmation, sig.WindowCount(2, 0, 0))
        self.assertEqual(overage.confirmation, sig.WindowCount(1, 1, 1))

    def test_a_spawn_continues_a_task_only_inside_the_window_after_the_prior_stop(self) -> None:
        stopped_at = _NOW - _DAY
        rows = [
            ("starts at the prior stop", "t", stopped_at, stopped_at, True),
            ("starts just inside the window", "t", stopped_at, stopped_at + 59 * _MINUTE, True),
            ("starts at the window end", "t", stopped_at, stopped_at + self._WINDOW, False),
            ("starts before the prior stop", "t", stopped_at, stopped_at - _MINUTE, False),
            ("starts in another parent session", "u", stopped_at, stopped_at + _MINUTE, False),
            ("the prior spawn has no SubagentStop", "t", None, stopped_at + _MINUTE, False),
        ]
        for name, session, prior_stop, started_at, is_continuation in rows:
            with self.subTest(name):
                prior = _get_spawn(
                    "prior", stopped_at - 30 * _MINUTE, session_id="t",
                    has_subagent_stop=prior_stop is not None, stopped_at=prior_stop,
                )
                later = _get_spawn("later", started_at, session_id=session)
                expected = [(prior, later)] if is_continuation else [(prior,), (later,)]
                self.assertEqual(sig.get_tasks([later, prior], self._WINDOW), expected)
                self.assertEqual(sig.get_tasks([later, prior], timedelta(0)), [(prior,), (later,)])

    def test_a_continuation_joins_the_qualifying_task_whose_last_member_stopped_latest(
        self,
    ) -> None:
        """The joined task decides which arm the continuation's overage counts in. Three open
        tasks stop in another order than they were created → earliest-stopped, first-created
        and last-created each pick a task other than the latest-stopped one."""
        started_at = _NOW - _DAY
        opened = [
            _get_spawn(
                agent_id, started_at + start * _MINUTE, session_id="t",
                stopped_at=started_at + stop * _MINUTE,
            )
            for agent_id, start, stop in (
                ("stops-mid", 0, 40), ("stops-last", 5, 50), ("stops-first", 10, 30)
            )
        ]
        later = _get_spawn("later", started_at + 55 * _MINUTE, session_id="t")
        self.assertEqual(
            sig.get_tasks([later, *opened], self._WINDOW),
            [(opened[0],), (opened[1], later), (opened[2],)],
        )

    def test_a_task_overruns_on_a_member_overage_or_combined_tool_use_reaching_a_budget(
        self,
    ) -> None:
        rows = [
            ("combined tool_use one call below the budget", (0, 0), (25, 14), False),
            ("combined tool_use reaching the budget", (0, 0), (25, 15), True),
            ("an unrecorded member adds nothing", (0, 0), (39, None), False),
            ("one member records an overage", (0, 1), (5, 5), True),
            ("a single spawn reaching the budget", (0,), (40,), True),
        ]
        for name, overages, tool_uses, expected in rows:
            with self.subTest(name):
                facts = enumerate(zip(overages, tool_uses, strict=True))
                members = tuple(
                    _get_spawn(f"m{index}", _NOW, overage_rows=overage, tool_use_actual=tool_use)
                    for index, (overage, tool_use) in facts
                )
                self.assertIs(sig.is_task_overrun(members, 40), expected)


    def test_a_task_open_at_evaluation_counts_on_no_side_and_reports_its_spawns_pending(
        self,
    ) -> None:
        """Open = a member may still be running, or a continuation may still start
        (evaluated_at before the last stop + W)."""
        end = self.windows.end
        first = _get_agent_ids("open-first", 1, is_floor=True)[0]
        last_stop = end - 5 * _MINUTE
        stopped = _get_spawn(first, end - 40 * _MINUTE, overage_rows=1, stopped_at=last_stop)
        pending_member = _get_spawn("open-cont", end - 20 * _MINUTE, has_subagent_stop=False)
        before_pending = stopped._replace(stopped_at=end - 30 * _MINUTE)
        rows = [
            ("a member still pending", [before_pending, pending_member], self._WINDOW,
             end + timedelta(hours=2), (0, 0, 0), 2),
            ("W still open at evaluation", [stopped], self._WINDOW,
             last_stop + self._WINDOW - _MINUTE, (0, 0, 0), 1),
            ("W closed exactly at evaluation", [stopped], self._WINDOW,
             last_stop + self._WINDOW, (1, 1, 1), 0),
            ("W = 0 holds no stopped task open", [stopped], timedelta(0), last_stop, (1, 1, 1), 0),
        ]
        for name, spawns, window, evaluated_at, confirmation, pending in rows:
            with self.subTest(name):
                floor = _get_floor(
                    spawns, self.windows, evaluated_at=evaluated_at, redelegation_window=window
                )
                self.assertEqual(
                    (floor.confirmation, floor.pending), (sig.WindowCount(*confirmation), pending)
                )

    def test_a_spawn_read_only_as_a_task_member_adds_nothing_to_unjoinable_or_pending(
        self,
    ) -> None:
        """The read takes spawns started in [windows.end, evaluated_at) as task members only."""
        evaluated_at = self.windows.end + timedelta(hours=2)
        after_end = self.windows.end + timedelta(hours=1)
        passing = _get_passing_spawns(self.windows)
        rows = [
            ("a stopless spawn inside the grace", _get_spawn(
                "late", after_end, session_id="late", has_subagent_stop=False)),
            ("a NULL-agent_id spawn", _get_spawn(None, after_end, session_id="late")),
        ]
        for name, late in rows:
            for metric_key in sorted(sig.METRIC_KEYS):
                with self.subTest(name, metric_key=metric_key):
                    self.assertEqual(
                        _get_floor([*passing, late], self.windows, metric_key=metric_key,
                                   evaluated_at=evaluated_at),
                        _get_floor(passing, self.windows, metric_key=metric_key,
                                   evaluated_at=evaluated_at),
                    )


class TestToolBudgetResolution(unittest.TestCase):
    """A task's budget is the TOOL_USE budget advisory-subagent-budget.sh resolves."""

    _HOOK = _HOOKS_DIR / "advisory-subagent-budget.sh"

    def _get_recorded_budget(self, environ: dict[str, str], seeded_count: int) -> int | None:
        """The budget the hook records one call past `seeded_count`; None = no row written."""
        with tempfile.TemporaryDirectory() as sandbox:
            root = Path(sandbox)
            (root / "counters").mkdir()
            (root / "counters" / "agent-a").write_text(f"{seeded_count}\n", encoding="utf-8")
            rows = root / "writer-rows"
            writer = root / "stub-writer.sh"
            writer.write_text(f'#!/bin/bash\ncat >>"{rows}"\n', encoding="utf-8")
            writer.chmod(0o755)
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": sandbox,
                "GA_DATA_ROOT": sandbox,
                "SUBAGENT_TOOL_BUDGET_DIR": str(root / "counters"),
                "SUBAGENT_OVERAGE_WRITER": str(writer),
                **environ,
            }
            subprocess.run(
                ["bash", str(self._HOOK)], input='{"agent_id":"agent-a"}', env=env,
                capture_output=True, text=True, check=True, timeout=30,
            )
            if not rows.exists():
                return None
            return json.loads(rows.read_text(encoding="utf-8"))["budget"]

    def test_the_resolved_budget_is_the_one_the_hook_records_at_its_crossing(self) -> None:
        rows = [
            ("unset", None),
            ("empty", ""),
            ("an override", "25"),
            ("a leading zero", "08"),
            ("not a number", "abc"),
            ("zero", "0"),
        ]
        for name, value in rows:
            with self.subTest(name):
                environ = {} if value is None else {"SUBAGENT_TOOL_BUDGET": value}
                budget = sig.get_tool_budget(environ)
                self.assertEqual(self._get_recorded_budget(environ, budget - 1), budget)


_GAP = SimpleNamespace(START=datetime(2026, 9, 1, tzinfo=_UTC), END_MIN=28 * 24 * 60)
_GAP.END = _GAP.START + _GAP.END_MIN * _MINUTE


def _get_at(minutes: float) -> datetime:
    return _GAP.START + minutes * _MINUTE


def _get_run(
    agent_id: str,
    start_min: float,
    stop_min: float | None,
    *,
    session_id: str | None = "s",
    overage_rows: int = 0,
    tool_use_actual: int | None = None,
) -> sig.SpawnFacts:
    """A spawn starting and stopping `start_min` / `stop_min` minutes after `_GAP.START`."""
    return _get_spawn(
        agent_id, _get_at(start_min), session_id=session_id, overage_rows=overage_rows,
        has_subagent_stop=stop_min is not None,
        stopped_at=None if stop_min is None else _get_at(stop_min), tool_use_actual=tool_use_actual,
    )


class TestOverranGaps(unittest.TestCase):
    """An overran gap: an overran spawn's stop to the next same-type start in its session."""

    def _get_gaps(self, spawns: list[sig.SpawnFacts]) -> list[float]:
        window = sig.Window(_GAP.START, _GAP.END)
        return sig.get_overran_gaps({"dev-shell": spawns}, window, tool_budget=40)["dev-shell"]

    def test_each_gap_runs_to_the_next_start_in_the_overran_spawns_session(self) -> None:
        overran = _get_run("o", 0, 10, overage_rows=1)
        rows = [
            ("a start exactly at the stop is the next start, gap 0",
             [overran, _get_run("n", 10, None)], [0.0]),
            ("the earliest later start is the next start",
             [overran, _get_run("late", 25, None), _get_run("n", 15.5, None)], [5.5]),
            ("a start before the stop is never the next start",
             [overran, _get_run("early", 5, 30)], []),
            ("a spawn is never its own next start", [_get_run("zero", 10, 10, overage_rows=1)], []),
            ("a start in another session is never the next start",
             [overran, _get_run("t", 12, None, session_id="t"), _get_run("n", 30, None)], [20.0]),
            ("an overran spawn alone in its session adds no gap", [overran], []),
        ]
        for name, spawns, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_gaps(spawns), expected)

    def test_only_a_stopped_session_mapped_spawn_at_or_over_the_budget_is_overran(self) -> None:
        rows = [
            ("a tool_use-only overrun reaching the budget is overran",
             [_get_run("tu", 0, 10, tool_use_actual=40), _get_run("n", 13, None)], [3.0]),
            ("tool_use one below the budget is not overran",
             [_get_run("tu", 0, 10, tool_use_actual=39), _get_run("n", 13, None)], []),
            ("a spawn with no SubagentStop adds no gap",
             [_get_run("open", 0, None, overage_rows=1), _get_run("n", 13, None)], []),
            ("a spawn with no parent session adds no gap",
             [_get_run("x", 0, 10, session_id=None, overage_rows=1),
              _get_run("n", 13, None, session_id=None)], []),
        ]
        for name, spawns, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_gaps(spawns), expected)

    def test_the_overran_spawns_own_start_places_its_gap_in_the_half_open_window(self) -> None:
        rows = [
            ("started at the window start", 0, [5.0]),
            ("started a minute before the window start", -1, []),
            ("started a minute before the window end, its next start after the end",
             _GAP.END_MIN - 1, [5.0]),
            ("started at the window end", _GAP.END_MIN, []),
        ]
        for name, start_min, expected in rows:
            with self.subTest(name):
                spawns = [
                    _get_run("o", start_min, start_min + 0.5, overage_rows=1),
                    _get_run("n", start_min + 5.5, None),
                ]
                self.assertEqual(self._get_gaps(spawns), expected)

    def test_each_agent_types_gaps_are_measured_to_its_own_types_next_start(self) -> None:
        spawns_by_type = {
            "dev-shell": [_get_run("shell", 0, 10, overage_rows=1), _get_run("shell-n", 30, None)],
            "dev-react": [
                _get_run("react", 12, 20),
                _get_run("react-o", 40, 50, overage_rows=1),
                _get_run("react-n", 52, None),
            ],
        }
        gaps = sig.get_overran_gaps(
            spawns_by_type, sig.Window(_GAP.START, _GAP.END), tool_budget=40
        )
        self.assertEqual(gaps, {"dev-shell": [20.0], "dev-react": [2.0]})


class TestRedelegationWindow(unittest.TestCase):
    """W: the own overran 90th percentile rounded up at ≥ 100 own gaps, else the pooled one at
    ≥ 100 pooled gaps, else 60 minutes — each with its tier and gap count."""

    def test_the_tier_follows_the_gap_counts(self) -> None:
        rows = [
            ("own at 100 own gaps", [5.0] * 100, [50.0] * 200, (5, "own", 100)),
            ("pooled at 99 own gaps and 100 pooled gaps", [5.0] * 99, [50.0] * 100,
             (50, "pooled", 100)),
            ("60 minutes below both, with the agent's own gap count", [5.0] * 40, [50.0] * 99,
             (60, "default", 40)),
            ("60 minutes with no gap at all", [], [], (60, "default", 0)),
        ]
        for name, own, pooled, expected in rows:
            with self.subTest(name):
                self.assertEqual(
                    sig.get_redelegation_window(own, pooled), sig.RedelegationWindow(*expected)
                )

    def test_w_is_the_inclusive_90th_percentile_rounded_up_to_a_whole_minute(self) -> None:
        rows = [
            # inclusive: position 0.9 × 99 = 89.1 → 10 + 0.1 × (20 − 10) = 11; exclusive gives 19
            ("90 gaps of 10 and 10 of 20 give 11", [10.0] * 90 + [20.0] * 10, 11),
            ("a 90th percentile of exactly 119 stays 119", [119.0] * 100, 119),
            ("a fractional 90th percentile rounds up", [10.2] * 100, 11),
        ]
        for name, gaps, expected in rows:
            with self.subTest(name):
                self.assertEqual(sig.get_redelegation_window(gaps, gaps).minutes, expected)

    def test_a_pooled_90th_percentile_of_59_1_minutes_yields_60(self) -> None:
        window = sig.get_redelegation_window([5.0] * 20, [59.1] * 100)
        self.assertEqual(window, sig.RedelegationWindow(60, "pooled", 100))


class TestFollowUpCounts(unittest.TestCase):
    """A counted spawn's follow-ups: other same-type starts in its session in [stop, stop + W)."""

    _W = 60 * _MINUTE
    _CLOSED = _GAP.END + 30 * _DAY  # every counted spawn's window closed

    def _get_counts(
        self, spawns_by_type: dict[str, list[sig.SpawnFacts]], evaluated_at: datetime = _CLOSED
    ) -> dict[str | None, int]:
        counts = sig.get_follow_up_counts(
            spawns_by_type,
            "dev-shell",
            sig.Window(_GAP.START, _GAP.END),
            redelegation_window=self._W,
            evaluated_at=evaluated_at,
        )
        return {spawn.agent_id: count for spawn, count in counts}

    def test_each_follow_up_inside_w_counts_once_for_each_spawn_it_follows(self) -> None:
        spawn = _get_run("a", 0, 10)
        end = _GAP.END_MIN
        rows = [
            ("a stopless, non-overran follow-up inside W counts once",
             [spawn, _get_run("f", 30, None)], {"a": 1}),
            ("a follow-up exactly at the stop counts", [spawn, _get_run("f", 10, None)], {"a": 1}),
            ("a follow-up at stop + W does not count", [spawn, _get_run("f", 70, None)], {"a": 0}),
            ("a start before the stop is no follow-up", [spawn, _get_run("f", 5, None)], {"a": 0}),
            ("one follow-up inside two spawns' windows counts for each",
             [spawn, _get_run("c", 5, 20), _get_run("f", 30, None)], {"a": 1, "c": 1}),
            ("a follow-up in another parent session counts for none",
             [spawn, _get_run("f", 30, None, session_id="t")], {"a": 0}),
            ("a spawn is never its own follow-up", [_get_run("z", 10, 10)], {"z": 0}),
            ("a follow-up after the counting window ends, inside W, counts",
             [_get_run("a", end - 20, end - 10), _get_run("f", end + 5, None)], {"a": 1}),
        ]
        for name, spawns, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_counts({"dev-shell": spawns}), expected)

    def test_a_follow_up_of_another_agent_type_counts_for_none(self) -> None:
        spawns_by_type = {
            "dev-shell": [_get_run("a", 0, 10)],
            "dev-react": [_get_run("f", 30, None)],
        }
        self.assertEqual(self._get_counts(spawns_by_type), {"a": 0})

    def test_only_a_stopped_session_mapped_spawn_started_in_the_window_is_counted(self) -> None:
        rows = [
            ("a spawn with no SubagentStop", _get_run("a", 0, None), {}),
            ("a spawn with no parent session", _get_run("a", 0, 10, session_id=None), {}),
            ("a spawn started at the window start", _get_run("a", 0, 10), {"a": 0}),
            ("a spawn started a minute before the window start", _get_run("a", -1, 10), {}),
            ("a spawn started at the window end",
             _get_run("a", _GAP.END_MIN, _GAP.END_MIN + 10), {}),
        ]
        for name, spawn, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_counts({"dev-shell": [spawn]}), expected)

    def test_a_spawn_enters_the_count_once_its_stop_plus_w_reaches_the_evaluation_time(
        self,
    ) -> None:
        spawns = {"dev-shell": [_get_run("a", 0, 10), _get_run("f", 30, None)]}
        rows = [
            ("stop + W a minute after the evaluation time", _get_at(69), {}),
            ("stop + W equal to the evaluation time", _get_at(70), {"a": 1}),
        ]
        for name, evaluated_at, expected in rows:
            with self.subTest(name):
                self.assertEqual(self._get_counts(spawns, evaluated_at), expected)


class TestWindowedPrimitiveCallShape(unittest.TestCase):
    """The half-open window travels as one value and the scalars beside it go by keyword only,
    so a misplaced scalar raises instead of counting under the wrong value."""

    def test_each_primitive_refuses_its_keyword_only_options_by_position(self) -> None:
        window = sig.Window(_GAP.START, _GAP.END)
        spawns = [_get_run("a", 0, 10, overage_rows=1), _get_run("f", 30, None)]
        spawns_by_type = {"dev-shell": spawns}
        counting = {"redelegation_window": 60 * _MINUTE, "evaluated_at": _GAP.END + 30 * _DAY}
        rows = [
            ("get_overran_gaps", sig.get_overran_gaps, (spawns_by_type, window),
             {"tool_budget": 40}),
            ("get_follow_up_counts", sig.get_follow_up_counts,
             (spawns_by_type, "dev-shell", window), counting),
        ]
        for name, primitive, positional, options in rows:
            with self.subTest(name):
                primitive(*positional, **options)
                with self.assertRaises(TypeError):
                    primitive(*positional, *options.values())

@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestPatternFloorReadFailure(unittest.TestCase):
    """The window read fails closed: a read failure → None plus one stderr JSON line."""

    def setUp(self) -> None:
        self.windows = sig.get_pair_windows(_NOW)

    def test_a_read_failure_returns_none_and_reports_the_op(self) -> None:
        table_absent = mock.MagicMock()
        table_absent.__enter__.return_value = table_absent
        table_absent.cursor.return_value.__enter__.return_value.execute.side_effect = (
            pgdw.pg_errors.UndefinedTable('relation "core.spawn_manifest" does not exist')
        )
        rows = [
            ("connection error", mock.Mock(side_effect=pgdw.psycopg.OperationalError("refused")),
             "OperationalError"),
            ("undefined table", mock.Mock(return_value=table_absent), "UndefinedTable"),
        ]
        for name, connect, error_kind in rows:
            with self.subTest(name), mock.patch.object(pgdw.psycopg, "connect", connect):
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    floor = pgdw.read_pattern_floor("agent-x", "emit_failure", self.windows, _NOW)
                self.assertIsNone(floor)
                report = json.loads(stderr.getvalue())
                self.assertEqual(
                    (report["op"], report["error_kind"], report["metric_key"]),
                    ("read_pattern_floor", error_kind, "emit_failure"),
                )

    def test_a_set_read_failure_returns_none_and_reports_the_op(self) -> None:
        connect = mock.Mock(side_effect=pgdw.psycopg.OperationalError("refused"))
        stderr = io.StringIO()
        with mock.patch.object(pgdw.psycopg, "connect", connect):
            with contextlib.redirect_stderr(stderr):
                floors = pgdw.read_pattern_floors(["agent-x", "agent-y"], self.windows, _NOW)
        self.assertIsNone(floors)
        report = json.loads(stderr.getvalue())
        self.assertEqual(
            (report["op"], report["error_kind"], report["agents"]),
            ("read_pattern_floors", "OperationalError", 2),
        )

    def test_an_unknown_metric_key_is_refused_before_any_connect(self) -> None:
        with mock.patch.object(pgdw.psycopg, "connect") as connect:
            with self.assertRaises(ValueError):
                pgdw.read_pattern_floor("agent-x", "verified_fail", self.windows, _NOW)
        connect.assert_not_called()


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestPatternFloorsSetRead(unittest.TestCase):
    """Every agent's floors come from one provenance read, one column probe and one spawn read."""

    def test_one_spawn_read_serves_both_keys_of_every_agent(self) -> None:
        windows = sig.get_pair_windows(_NOW)
        # the read derives has_subagent_stop from the stop time → every stopped spawn carries one
        passing = [
            s._replace(stopped_at=s.started_at + 5 * _MINUTE) for s in _get_passing_spawns(windows)
        ]
        rows = [
            ("glass-atrium-dev-python", s.agent_id, s.session_id, s.started_at, s.overage_rows,
             s.stopped_at, [o["attribution_source"] for o in s.outcomes],
             [o.get("grader_verdict") for o in s.outcomes], s.tool_use_actual,
             *_PRE_FIELD, None, 1)  # + the unit's any-delivered and activation count
            for s in passing
        ]
        cursor = mock.MagicMock()
        cursor.fetchone.side_effect = [(windows.start.baseline,), (True,)]
        cursor.fetchall.return_value = rows
        conn = mock.MagicMock()
        conn.__enter__.return_value = conn
        conn.cursor.return_value.__enter__.return_value = cursor
        agents = ["glass-atrium-dev-python", "glass-atrium-dev-shell", "glass-atrium-dev-python"]
        with mock.patch.object(pgdw.psycopg, "connect", return_value=conn):
            floors = pgdw.read_pattern_floors(agents, windows, _NOW)
        spawn_reads = [c for c in cursor.execute.call_args_list if len(c.args) > 1]
        self.assertEqual(
            (cursor.execute.call_count, sorted(spawn_reads[0].args[1][0])),
            (3, ["glass-atrium-dev-python", "glass-atrium-dev-shell"]),
        )
        spawns_by_agent = {"glass-atrium-dev-python": passing, "glass-atrium-dev-shell": []}
        expected = {
            (agent, key): _get_floor(spawns, windows, metric_key=key, evaluated_at=_NOW)
            for agent, spawns in spawns_by_agent.items()
            for key in sig.METRIC_KEYS
        }
        self.assertEqual(floors, expected)


def _load_aggregator():  # noqa: ANN202 — module object
    """Import learning-aggregator.py despite its dashed name; loading runs no PG code."""
    spec = importlib.util.spec_from_file_location(
        "learning_aggregator", _HOOKS_DIR / "learning-aggregator.py"
    )
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    with contextlib.redirect_stderr(io.StringIO()):
        spec.loader.exec_module(module)
    return module


agg = _load_aggregator()
_WINDOWS = sig.get_pair_windows(_NOW)
_PYTHON = "glass-atrium-dev-python"
_SHELL = "glass-atrium-dev-shell"
_PATTERN1_CORE = "repeated failure by same agent"
_PATTERN5_CORE = "agent instruction-improvement candidate (failure rate)"
_BUDGET_CORE = "budget-overage concentration"
_EMIT_FAILURE_CORE = "emit-failure concentration"


def _get_outcome(agent: str, record_ts: datetime | None, result: str = "blocked") -> dict:
    return {
        "record_ts": record_ts, "pg_audit_ref": f"pg:{agent}", "agent": agent,
        "task_type": "feature", "result": result, "revision_count": 0, "review_flag": False,
        "grader_verdict": "", "metric_pass": None, "lesson": "pinned lesson",
        "attribution_source": "hook-input",
    }


def _get_spike(agent: str, at: datetime) -> list[dict]:
    """Three negative rows: patterns 1 and 5 both hold for `agent` over them."""
    return [_get_outcome(agent, at + timedelta(minutes=m)) for m in range(3)]


def _get_held_window(agent: str) -> list[dict]:
    return _get_spike(agent, _WINDOWS.start.detection + _DAY) + _get_spike(
        agent, _WINDOWS.start.confirmation + _DAY
    )


def _get_overrun_spike(agent: str, at: datetime) -> list[dict]:
    """Three measured rows overrunning their declared [SIZE-EST]: pattern 8 holds over them."""
    body = "# Outcome Record\n\n- **Tool use**: actual=40 declared=20\n"
    return [
        {"agent": agent, "body_md": body, "record_ts": at + timedelta(minutes=m)}
        for m in range(3)
    ]


def _get_stub_floor(verdict: str) -> sig.FloorResult:
    """A floor of `verdict` over empty windows, for a run that asserts on statuses only."""
    empty = sig.WindowCount(spawns=0, events=0, sessions=0)
    cause = {
        sig.VERDICT_PASS: sig.FLOOR_CAUSE_PASSED,
        sig.VERDICT_FAIL: sig.FLOOR_CAUSE_BOTH_WEEKS,
        sig.VERDICT_INSUFFICIENT_BASELINE: sig.FLOOR_CAUSE_BASELINE_COVERAGE,
    }[verdict]
    return sig.FloorResult(verdict, empty, empty, empty, 0, 0, cause)


class _FakeLearningLog:
    """core.learning_log stand-in with the writers' contracts: the upsert replaces the stored
    frequency and keeps a stored 'dormant'; the status writer moves only a row holding the other
    pair member."""

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}
        self.upserts: list[dict] = []

    def put_row(self, signature: str, status: str, transition_at: datetime | None = None) -> None:
        self.rows[signature] = {
            "id": len(self.rows) + 1, "frequency": 3, "status": status,
            "last_transition_at": transition_at, "reason": None,
        }

    def read(self) -> dict:
        out = {}
        for signature, row in self.rows.items():
            core, agent = signature.split("|", 1)
            out[(core, agent)] = {**row, "approval_tier": "user-pending"}
        return out

    def upsert(self, **kwargs: object) -> None:
        self.upserts.append(kwargs)
        row = self.rows.get(kwargs["pattern_signature"])
        if row is None:
            self.put_row(kwargs["pattern_signature"], kwargs["status"])
        elif row["status"] != "dormant":
            row["status"] = kwargs["status"]
        self.rows[kwargs["pattern_signature"]]["frequency"] = kwargs["frequency"]

    def put_status(self, pattern_id: int, status: str, reason: str) -> SimpleNamespace:
        row = next(r for r in self.rows.values() if r["id"] == pattern_id)
        if row["status"] == status or row["status"] not in ("identified", "dormant"):
            return SimpleNamespace(outcome="not_matched", row_id=None)
        row.update(status=status, reason=reason, last_transition_at=_NOW)
        return SimpleNamespace(outcome="moved", row_id=pattern_id)

    def get_status(self, signature: str) -> str:
        return self.rows[signature]["status"]


class _AggregatorRun(unittest.TestCase):
    """main() over fake seams: batch and window outcome reads, floors, the learning log."""

    def setUp(self) -> None:
        self.log = _FakeLearningLog()
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.registry = self.scratch / "agent-registry.json"
        roster = {"agents": {_PYTHON: {}, _SHELL: {}}}
        self.registry.write_text(json.dumps(roster), encoding="utf-8")

    def _run(self, *, batch: Iterable[dict] = (), window: list[dict] | None = None,
             floors: dict[tuple[str, str], str | None] | None = None,
             overages: Iterable[str] = (), size_est: Iterable[dict] = (),
             is_floor_unreadable: bool = False, aggregator: ModuleType | None = None,
             read_floors: object = None, now: datetime = _NOW,
             seams: dict[str, object] | None = None) -> str:
        """`seams` replaces any default stand-in by its aggregator name."""
        floors = floors or {}
        batch, overages, size_est = list(batch), list(overages), list(size_est)
        module = aggregator or agg
        self.floor_reads: list[list[str]] = []

        def _read_floors(agents: Iterable[str], windows: object, evaluated_at: object):  # noqa: ANN202
            agents = list(agents)
            self.floor_reads.append(agents)
            if is_floor_unreadable:
                return None
            return {
                (agent, key): _get_stub_floor(floors.get((agent, key), sig.VERDICT_FAIL))
                for agent in agents for key in sig.METRIC_KEYS
            }

        patches = {
            "HAS_PG_DUALWRITE": True,
            "AUDIT_QUEUE_FILE": str(self.scratch / "audit-queue.txt"),
            "AUDIT_QUEUE_PG_OFFSET_FILE": str(self.scratch / "audit-queue-pg-offset"),
            "_get_utc_now": lambda: now,
            "_pg_read_aggregator_watermark": lambda name: 0.0,
            "_pg_read_outcomes_since": lambda since: batch,
            "_pg_read_outcome_window": lambda since: window,
            "_pg_read_learning_log_signatures": self.log.read,
            "_pg_upsert_learning_pattern": self.log.upsert,
            "_pg_put_learning_pattern_status": self.log.put_status,
            "_pg_read_pattern_floors": read_floors or _read_floors,
            "_pg_update_aggregator_state": lambda **kw: None,
            "_pg_batch_complete": lambda summary: None,
            "_pg_insert_audit_queue_rows": lambda rows: 0,
            "_pg_insert_liveness_observation": lambda **kw: True,
            "_read_budget_overages": lambda _bounds: [{"agent_type": a} for a in overages],
            "_read_size_est_pairs": lambda _bounds: [],
            "_read_size_est_window": lambda _bounds: size_est if window is not None else None,
            **(seams or {}),
        }
        # only a failed dual-write import leaves _pg_* seams absent; any other miss must raise
        is_import_failed = not module.HAS_PG_DUALWRITE
        for name, value in patches.items():
            is_created = is_import_failed and name.startswith("_pg_")
            patcher = mock.patch.object(module, name, value, create=is_created)
            patcher.start()
            self.addCleanup(patcher.stop)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.status = module.main(registry_path=str(self.registry))
        return stderr.getvalue()

    def _get_keys(self) -> dict[str, object]:
        return {u["pattern_signature"]: u.get("metric_key") for u in self.log.upserts}


class TestAggregatorKeyedEmit(_AggregatorRun):
    """A keyed pattern is written only when its S2f floor passes; discovery rows stay keyless."""

    def test_a_keyed_row_is_emitted_only_when_its_floor_passes(self) -> None:
        self._run(
            batch=[_get_outcome(_PYTHON, _NOW - timedelta(hours=2), "done")],
            window=[],
            overages=[_PYTHON] * 3 + [_SHELL] * 3,
            floors={(_PYTHON, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS,
                    (_SHELL, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_FAIL,
                    (_SHELL, sig.METRIC_EMIT_FAILURE): sig.VERDICT_INSUFFICIENT_BASELINE},
        )
        self.assertEqual(self._get_keys(), {f"{_BUDGET_CORE}|{_PYTHON}": sig.METRIC_BUDGET_OVERAGE})

    def test_one_floor_read_per_run_covers_each_candidate_agent_once(self) -> None:
        stored_only = "glass-atrium-dev-db"
        self.log.put_row(f"{_EMIT_FAILURE_CORE}|{stored_only}", "dormant")
        self._run(window=[])
        self.assertEqual(
            [sorted(agents) for agents in self.floor_reads], [[stored_only, _PYTHON, _SHELL]]
        )

    def test_each_family_row_carries_its_key_and_discovery_rows_none(self) -> None:
        self._run(
            batch=_get_spike(_PYTHON, _NOW - timedelta(hours=2)),
            window=_get_held_window(_PYTHON),
            floors={(_PYTHON, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS,
                    (_PYTHON, sig.METRIC_EMIT_FAILURE): sig.VERDICT_PASS},
        )
        self.assertEqual(self._get_keys(), {
            f"{_PATTERN1_CORE}|{_PYTHON}": None,
            f"{_PATTERN5_CORE}|{_PYTHON}": None,
            f"{_BUDGET_CORE}|{_PYTHON}": sig.METRIC_BUDGET_OVERAGE,
            f"{_EMIT_FAILURE_CORE}|{_PYTHON}": sig.METRIC_EMIT_FAILURE,
        })


_DB = "glass-atrium-dev-db"
_REACT = "glass-atrium-dev-react"
_QA = "glass-atrium-qa-tester"
_FLOOR_LINE = "[learning-aggregator] keyed floors: "


def _get_week_spawns(
    prefix: str, start: datetime, *, sessions: int, events: int
) -> list[sig.SpawnFacts]:
    """`events` overage spawns spread over `sessions` parent sessions, then as many quiet ones."""
    return [
        _get_spawn(
            agent_id, start + index * _MINUTE, session_id=f"{prefix}-session-{index % sessions}",
            overage_rows=int(index < events),
        )
        for index, agent_id in enumerate(_get_agent_ids(prefix, 2 * events, is_floor=True))
    ]


def _get_agent_spawns(
    detection: tuple[int, int], confirmation: tuple[int, int], *, has_baseline: bool = True
) -> list[sig.SpawnFacts]:
    """One agent's spawns from (sessions, events) per week, over a 1/10 floor-half baseline."""
    baseline = (
        _get_baseline_spawns(_WINDOWS.start.detection - 20 * _DAY, events=1, quiet=9)
        if has_baseline else []
    )
    return (
        baseline
        + _get_week_spawns(
            "det", _WINDOWS.start.detection, sessions=detection[0], events=detection[1]
        )
        + _get_week_spawns(
            "conf", _WINDOWS.start.confirmation, sessions=confirmation[0], events=confirmation[1]
        )
    )


def _get_floor_reader(
    spawns_by_agent: dict[str, list[sig.SpawnFacts]], provenance_start: datetime | None = None
):  # noqa: ANN202 — read_pattern_floors' call shape
    """read_pattern_floors without its SQL: the real floor over each agent's fixture spawns."""

    def _read(agents: Iterable[str], windows: sig.PairWindows, evaluated_at: datetime):  # noqa: ANN202
        start = windows.start.baseline if provenance_start is None else provenance_start
        return {
            (agent, key): sig.get_floor_verdict(
                spawns_by_agent.get(agent, []), key, windows, start, evaluated_at
            )
            for agent in agents for key in sig.METRIC_KEYS
        }

    return _read


class TestAggregatorKeyedFloorLine(_AggregatorRun):
    """Each run prints one info line with every keyed family's floor state — the session and
    event counts the floor counted and the rule that set its verdict — so a floor that never
    passes shows in the nightly log."""

    def setUp(self) -> None:
        super().setUp()
        self.roster = (_PYTHON, _SHELL, _DB, _REACT, _QA)
        self._put_roster(self.roster)

    def _put_roster(self, agents: Iterable[str]) -> None:
        roster = {"agents": {agent: {} for agent in agents}}
        self.registry.write_text(json.dumps(roster), encoding="utf-8")

    def _get_floor_lines(self, stderr: str) -> list[str]:
        return [line for line in stderr.splitlines() if line.startswith(_FLOOR_LINE)]

    def _get_floor_line(self, stderr: str) -> str:
        lines = self._get_floor_lines(stderr)
        self.assertEqual(len(lines), 1, stderr)
        return lines[0]

    def test_the_line_tallies_every_family_and_names_at_most_six(self) -> None:
        spawns = {
            _PYTHON: _get_agent_spawns((5, 5), (5, 5)),
            _SHELL: _get_agent_spawns((2, 12), (5, 5)),
            _DB: _get_agent_spawns((5, 5), (4, 4)),
            _REACT: _get_agent_spawns((5, 5), (5, 5), has_baseline=False),
            _QA: _get_agent_spawns((6, 6), (6, 6)),
        }
        self.log.put_row(f"{_BUDGET_CORE}|{_QA}", "rejected")
        line = self._get_floor_line(self._run(window=[], read_floors=_get_floor_reader(spawns)))
        self.assertEqual(
            line,
            "[learning-aggregator] keyed floors: 10 families (min 5 sessions per week): "
            "fail[confirmation-sessions]=1, fail[detection-and-confirmation-sessions]=4, "
            "fail[detection-sessions]=1, insufficient-baseline[baseline-empty]=2, pass=1, "
            "pass-not-written[closed-row]=1; sessions/events: "
            f"{_QA} budget_overage detection=6/6 confirmation=6/6 pass-not-written[closed-row]; "
            f"{_PYTHON} budget_overage detection=5/5 confirmation=5/5 pass; "
            f"{_SHELL} budget_overage detection=2/12 confirmation=5/5 fail[detection-sessions]; "
            f"{_REACT} budget_overage detection=5/5 confirmation=5/5 "
            "insufficient-baseline[baseline-empty]; "
            f"{_DB} budget_overage detection=5/5 confirmation=4/4 fail[confirmation-sessions]; "
            f"{_DB} emit_failure detection=0/0 confirmation=0/0 "
            "fail[detection-and-confirmation-sessions]; 4 more not shown",
        )
        self.assertEqual(self.log.get_status(f"{_BUDGET_CORE}|{_QA}"), "rejected")

    def test_a_short_covered_baseline_is_named_on_every_family(self) -> None:
        spawns = {_PYTHON: _get_agent_spawns((5, 5), (5, 5))}
        start = _WINDOWS.start.detection - 27 * _DAY
        line = self._get_floor_line(
            self._run(window=[], read_floors=_get_floor_reader(spawns, provenance_start=start))
        )
        self.assertIn("insufficient-baseline[baseline-coverage]=10;", line)
        self.assertIn(
            f"{_PYTHON} budget_overage detection=5/5 confirmation=5/5 "
            "insufficient-baseline[baseline-coverage]",
            line,
        )

    def test_a_passing_family_the_intake_gate_drops_is_named_not_written(self) -> None:
        off_roster = "glass-atrium-not-a-roster-agent"
        self.log.put_row(f"{_BUDGET_CORE}|{off_roster}", "identified")
        line = self._get_floor_line(
            self._run(window=[], floors={(off_roster, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS})
        )
        self.assertIn(
            f"{off_roster} budget_overage detection=0/0 confirmation=0/0 "
            "pass-not-written[unregistered_agent]",
            line,
        )

    def test_a_passing_family_is_named_held_only_while_its_row_stays_dormant(self) -> None:
        detection = _WINDOWS.start.detection
        rows = [
            ("pair started before the row's transition", detection + _DAY, False,
             "dormant", "pass-held[dormant-row]"),
            ("pair started after the row's transition", detection - _DAY, False,
             "identified", "pass"),
            ("the return to identified failed", detection - _DAY, True,
             "dormant", "pass-held[dormant-row]"),
        ]
        signature = f"{_BUDGET_CORE}|{_PYTHON}"
        for name, transition_at, is_write_failed, status, state in rows:
            with self.subTest(name):
                self.log = _FakeLearningLog()
                self.log.put_row(signature, "dormant", transition_at)
                if is_write_failed:
                    failed = SimpleNamespace(outcome="failed", row_id=None)
                    self.log.put_status = mock.Mock(return_value=failed)
                line = self._get_floor_line(self._run(
                    window=[], floors={(_PYTHON, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS}
                ))
                self.assertEqual(self.log.get_status(signature), status)
                self.assertIn(
                    f"{_PYTHON} budget_overage detection=0/0 confirmation=0/0 {state};", line
                )

    def test_a_large_roster_still_prints_one_bounded_line(self) -> None:
        self._put_roster(f"glass-atrium-agent-{index:02d}" for index in range(40))
        stderr = self._run(window=[])
        line = self._get_floor_line(stderr)
        self.assertTrue(line.startswith(f"{_FLOOR_LINE}80 families (min 5 sessions per week): "))
        self.assertEqual(line.count(" detection="), 6)
        self.assertTrue(line.endswith("; 74 more not shown"), line)
        self.assertLess(len(line), 1000)

    def test_the_line_is_no_warning_and_carries_no_session_id(self) -> None:
        spawns = {_SHELL: _get_agent_spawns((2, 12), (5, 5))}
        line = self._get_floor_line(self._run(window=[], read_floors=_get_floor_reader(spawns)))
        self.assertNotIn("WARN", line)
        self.assertNotIn("-session-", line)

    def test_an_agent_name_cannot_start_a_second_log_line(self) -> None:
        forged = "evil\n[learning-aggregator] WARN: forged"
        token = "evil?[learning-aggregator]?WARN:?forged"
        signature = f"{_BUDGET_CORE}|{forged}"
        passing = {(forged, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS}
        rows = [
            ("failing floor", {}, True, None, f"{token} budget_overage "),
            ("passing floor at the intake gate", passing, True, None,
             f"pattern skip (unregistered agent '{token}')"),
            ("upsert refused as invalid", passing, False, ValueError("refused"),
             f"learning_log PG skip (validation): {_BUDGET_CORE}|{token} | "),
            ("upsert failed", passing, False, RuntimeError("lost"),
             f"learning_log PG skip (RuntimeError): {_BUDGET_CORE}|{token} | "),
        ]
        for name, floors, is_registry_readable, upsert_error, expected in rows:
            with self.subTest(name):
                self.log = _FakeLearningLog()
                self.log.put_row(signature, "identified")
                if upsert_error is not None:
                    self.log.upsert = mock.Mock(side_effect=upsert_error)
                self._put_roster((_PYTHON,))
                if not is_registry_readable:
                    self.registry.unlink()
                stderr = self._run(window=[], floors=floors)
                self.assertIn(expected, stderr)
                self.assertEqual(
                    [ln for ln in stderr.splitlines() if ln.startswith("[learning-aggregator] WARN")],
                    [],
                )

    @unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
    def test_a_failed_database_write_reports_the_agent_name_inside_one_log_line(self) -> None:
        forged = "evil\n[learning-aggregator] WARN: forged"
        signature = f"{_BUDGET_CORE}|{forged}"
        error = 'connection to "/tmp/.s.PGSQL.5432" failed\n\tIs the server running locally?'
        self.log.put_row(signature, "identified")
        self.log.upsert = pgdw.upsert_learning_pattern
        self.registry.unlink()
        refused = mock.Mock(side_effect=pgdw.psycopg.OperationalError(error))
        with mock.patch.object(pgdw.psycopg, "connect", refused), \
                mock.patch.object(pgdw, "RETRY_BACKOFF_SEC", 0):
            stderr = self._run(
                window=[], floors={(forged, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS}
            )
        lines = stderr.splitlines()
        self.assertEqual(
            [line for line in lines if line.startswith("[learning-aggregator] WARN")], []
        )
        reports = [json.loads(line) for line in lines if line.startswith("{")]
        self.assertEqual(
            [(report["op"], report["payload_ref"], report["message"]) for report in reports],
            [("upsert_learning_pattern", signature, error)],
        )

    def test_a_run_with_no_keyed_family_says_so(self) -> None:
        self.registry.unlink()
        stderr = self._run(window=[])
        self.assertEqual(self._get_floor_line(stderr), f"{_FLOOR_LINE}no keyed family")

    def test_a_failed_floor_read_prints_its_warning_and_no_floor_line(self) -> None:
        stderr = self._run(window=[], is_floor_unreadable=True)
        self.assertIn("no keyed pair verdict", stderr)
        self.assertEqual(self._get_floor_lines(stderr), [])


class TestAggregatorPairStatus(_AggregatorRun):
    """Every family row in the identified/dormant pair takes its status from the pair verdict."""

    def test_a_keyless_row_emitted_in_one_batch_but_failing_its_pair_is_written_dormant(
        self,
    ) -> None:
        self._run(batch=_get_spike(_PYTHON, _NOW - timedelta(hours=2)), window=[])
        for core in (_PATTERN1_CORE, _PATTERN5_CORE):
            row = self.log.rows[f"{core}|{_PYTHON}"]
            self.assertEqual(row["status"], "dormant", core)
            self.assertTrue(row["reason"].startswith(agg.PAIR_REASON_PREFIX), row["reason"])

    def test_a_keyless_row_holding_its_rule_in_both_windows_stays_identified(self) -> None:
        self._run(
            batch=_get_spike(_PYTHON, _NOW - timedelta(hours=2)), window=_get_held_window(_PYTHON)
        )
        for core in (_PATTERN1_CORE, _PATTERN5_CORE):
            self.assertEqual(self.log.get_status(f"{core}|{_PYTHON}"), "identified", core)

    def test_a_dormant_row_returns_only_on_a_new_passing_pair(self) -> None:
        detection = _WINDOWS.start.detection
        rows = [
            ("pair started before the transition", _PYTHON, detection + _DAY, "dormant"),
            ("pair started after the transition", _SHELL, detection - _DAY, "identified"),
        ]
        for _, agent, transition_at, _ in rows:
            self.log.put_row(f"{_PATTERN1_CORE}|{agent}", "dormant", transition_at)
        self._run(window=_get_held_window(_PYTHON) + _get_held_window(_SHELL))
        for name, agent, _, expected in rows:
            self.assertEqual(self.log.get_status(f"{_PATTERN1_CORE}|{agent}"), expected, name)

    def test_a_dormant_row_returns_on_a_passing_pair_only_while_its_agent_is_on_the_roster(
        self,
    ) -> None:
        roster = self.registry.read_text(encoding="utf-8")
        off_roster = "glass-atrium-not-a-roster-agent"
        rows = [
            ("off-roster dormant row with a new passing floor stays dormant",
             off_roster, True, "dormant"),
            ("roster dormant row with the same passing floor returns to identified",
             _PYTHON, True, "identified"),
            ("bare-form alias of a roster agent still returns to identified",
             _PYTHON.removeprefix("glass-atrium-"), True, "identified"),
            ("unreadable registry leaves an off-roster row free to return",
             off_roster, False, "identified"),
        ]
        for name, agent, is_registry_readable, expected in rows:
            self.log = _FakeLearningLog()
            if is_registry_readable:
                self.registry.write_text(roster, encoding="utf-8")
            else:
                self.registry.unlink()
            signature = f"{_BUDGET_CORE}|{agent}"
            self.log.put_row(signature, "dormant", _WINDOWS.start.detection - _DAY)
            self._run(window=[], floors={(agent, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS})
            self.assertEqual(self.log.get_status(signature), expected, name)

    def test_an_empty_batch_run_sweeps_rows_it_does_not_emit(self) -> None:
        rows = [
            ("legacy keyless row failing its pair", f"{_PATTERN5_CORE[:-1]} )|{_SHELL}", "dormant"),
            ("keyless row holding its pair", f"{_PATTERN1_CORE}|{_PYTHON}", "identified"),
            ("keyed row failing its floor", f"{_BUDGET_CORE}|{_SHELL}", "dormant"),
            ("keyed row passing its floor", f"{_BUDGET_CORE}|{_PYTHON}", "identified"),
            ("row of no aggregator family", f"hand-written pattern|{_SHELL}", "identified"),
        ]
        for _, signature, _ in rows:
            self.log.put_row(signature, "identified")
        self._run(window=_get_held_window(_PYTHON),
                  floors={(_PYTHON, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS})
        for name, signature, expected in rows:
            self.assertEqual(self.log.get_status(signature), expected, name)

    def test_a_size_est_row_takes_its_status_from_both_windows(self) -> None:
        core = agg._get_signature_core(f"{agg.SIZE_EST_UNDER_LABEL} (avg overrun +20 tool_uses)")
        detection, confirmation = _WINDOWS.start.detection, _WINDOWS.start.confirmation
        rows = [
            ("rule holds in detection and confirmation", _PYTHON, "identified"),
            ("rule holds in detection only", _SHELL, "dormant"),
        ]
        for _, agent, _ in rows:
            self.log.put_row(f"{core}|{agent}", "identified")
        self._run(
            window=[],
            size_est=_get_overrun_spike(_PYTHON, detection + _DAY)
            + _get_overrun_spike(_PYTHON, confirmation + _DAY)
            + _get_overrun_spike(_SHELL, detection + _DAY),
        )
        for name, agent, expected in rows:
            self.assertEqual(self.log.get_status(f"{core}|{agent}"), expected, name)

    def test_a_window_row_the_input_filter_excludes_contributes_to_no_pair(self) -> None:
        signature = f"{_PATTERN1_CORE}|{_PYTHON}"
        self.log.put_row(signature, "identified")
        excluded = [
            {**row, "attribution_source": "agent-id-missing"} for row in _get_held_window(_PYTHON)
        ]
        self._run(window=excluded)
        self.assertEqual(self.log.get_status(signature), "dormant")

    def test_a_data_root_without_an_outcomes_dir_still_sweeps(self) -> None:
        base_root = self.scratch / "ga-root"
        (base_root / "data").mkdir(parents=True)
        with mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(base_root)}):
            scratch_agg = _load_aggregator()
        signature = f"{_PATTERN1_CORE}|{_SHELL}"
        self.log.put_row(signature, "identified")
        self._run(window=[], aggregator=scratch_agg)
        self.assertEqual(self.log.get_status(signature), "dormant")

    def test_an_unreadable_window_or_floor_moves_no_row(self) -> None:
        signatures = (f"{_PATTERN5_CORE}|{_SHELL}", f"{_BUDGET_CORE}|{_SHELL}")
        for signature in signatures:
            self.log.put_row(signature, "identified")
        stderr = self._run(window=None, is_floor_unreadable=True)
        for signature in signatures:
            self.assertEqual(self.log.get_status(signature), "identified", signature)
        self.assertIn("no keyless pair verdict", stderr)
        self.assertIn("no keyed pair verdict", stderr)


class _FakeSignalDb:
    """core.outcomes, core.budget_overages and core.aggregator_state as the server answers them.

    A side read returns the rows inside the statement's own time bounds; a position without a
    zone is taken in the server's zone, UTC. `arriving` rows land right after the main read."""

    _IS_INSIDE: ClassVar[dict[str, object]] = {">": operator.gt, "<=": operator.le}

    def __init__(self) -> None:
        self.position = _NOW - _DAY
        self.outcomes: list[dict] = []
        self.overages: list[dict] = []
        self.arriving: dict[str, list[dict]] = {"outcomes": [], "overages": []}
        self.fetched: list[tuple[object, ...]] = []

    def get_position(self, _name: str) -> float:
        return self.position.timestamp()

    def put_position(self, *, last_processed_ts: datetime, **_columns: object) -> None:
        is_zoned = last_processed_ts.tzinfo is not None
        self.position = last_processed_ts if is_zoned else last_processed_ts.replace(tzinfo=_UTC)

    def get_outcomes(self, since: float) -> list[dict]:
        rows = [row for row in self.outcomes if row["record_ts"].timestamp() > since]
        self.outcomes += self.arriving["outcomes"]
        self.overages += self.arriving["overages"]
        self.arriving = {"outcomes": [], "overages": []}
        return sorted(rows, key=lambda row: row["record_ts"])

    def connect(self, *_args: object, **_options: object) -> contextlib.AbstractContextManager:
        return contextlib.nullcontext(self)

    def cursor(self) -> contextlib.AbstractContextManager:
        return contextlib.nullcontext(self)

    def execute(self, sql: str, params: tuple[object, ...]) -> None:
        is_overage = "core.budget_overages" in sql
        rows, column = (self.overages, "ts") if is_overage else (self.outcomes, "record_ts")
        bounds = list(zip(
            re.findall(rf"\b{column} (>|<=) to_timestamp\(%s\)", sql), params, strict=False
        ))
        names = re.match(r"SELECT (.+?) FROM", sql).group(1).split(", ")
        self.fetched = [
            tuple(row[name] for name in names)
            for row in rows
            if all(self._IS_INSIDE[sign](row[column].timestamp(), limit) for sign, limit in bounds)
        ]

    def fetchall(self) -> list[tuple[object, ...]]:
        return self.fetched


@contextlib.contextmanager
def _in_local_zone(name: str) -> Iterator[None]:
    try:
        with mock.patch.dict(os.environ, {"TZ": name}):
            time.tzset()
            yield
    finally:
        time.tzset()


def _get_overruns(at: datetime) -> list[dict]:
    """Three blocked outcomes that also overrun their declared size: patterns 1, 5 and 8 hold."""
    return [
        {**_get_outcome(_PYTHON, row["record_ts"]), **row}
        for row in _get_overrun_spike(_PYTHON, at)
    ]


def _get_overages(at: datetime, count: int) -> list[dict]:
    return [{"agent_type": _PYTHON, "ts": at} for _ in range(count)]


class _SignalDbRun(_AggregatorRun):
    """main() with its real side reads over one fake signal database, kept across runs."""

    _SIZE_EST_CORE = agg._get_signature_core(
        f"{agg.SIZE_EST_UNDER_LABEL} (avg overrun +20 tool_uses)"
    )
    _READ_OVERAGES = staticmethod(agg._read_budget_overages)
    _READ_SIZE_EST = staticmethod(agg._read_size_est_pairs)

    def setUp(self) -> None:
        super().setUp()
        self._reset()

    def _reset(self) -> None:
        self.db = _FakeSignalDb()
        self.log = _FakeLearningLog()

    def _run_at(self, now: datetime, **seams: object) -> str:
        driver = SimpleNamespace(connect=self.db.connect)
        with mock.patch.dict(sys.modules, {"psycopg": driver}):
            return self._run(
                window=[], now=now,
                floors={(_PYTHON, sig.METRIC_BUDGET_OVERAGE): sig.VERDICT_PASS},
                seams={
                    "_read_budget_overages": self._READ_OVERAGES,
                    "_read_size_est_pairs": self._READ_SIZE_EST,
                    "_pg_read_aggregator_watermark": self.db.get_position,
                    "_pg_read_outcomes_since": self.db.get_outcomes,
                    "_pg_update_aggregator_state": self.db.put_position,
                    **seams,
                },
            )

    def _get_count(self, core: str) -> int:
        return self.log.rows[f"{core}|{_PYTHON}"]["frequency"]


class TestAggregatorReadWindow(_SignalDbRun):
    """The main read and both side reads share one window, and the position is its end: over
    any two runs each row is counted by one of them."""

    def test_each_row_is_read_once_whatever_the_local_zone(self) -> None:
        for zone in ("America/Los_Angeles", "UTC", "Asia/Seoul"):
            with self.subTest(zone), _in_local_zone(zone):
                self._reset()
                self.db.outcomes = _get_spike(_PYTHON, _NOW - timedelta(hours=2))
                self._run_at(_NOW)
                self.db.outcomes += _get_spike(_PYTHON, _NOW + timedelta(minutes=30))
                self._run_at(_NOW + timedelta(hours=1))
                self.assertEqual(self._get_count(_PATTERN1_CORE), 6)

    def test_an_overage_row_is_counted_by_one_run_only(self) -> None:
        after_last_outcome = _get_overages(_NOW - timedelta(hours=1), 1)
        during_the_run = _get_overages(_NOW + timedelta(seconds=1), 1)
        rows = [
            ("stamped after the last outcome of the batch", after_last_outcome, []),
            ("arriving between the reads", [], during_the_run),
        ]
        for name, stored, arriving in rows:
            with self.subTest(name):
                self._reset()
                self.db.outcomes = _get_spike(_PYTHON, _NOW - timedelta(hours=2))
                self.db.overages = _get_overages(_NOW - timedelta(hours=3), 3) + stored
                self.db.arriving["overages"] = arriving
                self._run_at(_NOW)
                self.db.outcomes += _get_spike(_PYTHON, _NOW + timedelta(hours=1))
                self._run_at(_NOW + _DAY)
                self.assertEqual(self._get_count(_BUDGET_CORE), 4)

    def test_an_outcome_landing_during_the_run_is_counted_by_the_next_run_only(self) -> None:
        rows = [
            ("stamped before the run, its write still under way", _NOW - timedelta(seconds=2)),
            ("stamped during the run", _NOW + timedelta(seconds=1)),
        ]
        for name, stamped_at in rows:
            with self.subTest(name):
                self._reset()
                self.db.outcomes = [
                    *_get_overruns(_NOW - timedelta(hours=2)),
                    *_get_overruns(_NOW - timedelta(seconds=1))[:1],
                ]
                self.db.arriving["outcomes"] = _get_overruns(stamped_at)[:1]
                self._run_at(_NOW)
                self.db.outcomes += _get_overruns(_NOW + timedelta(hours=1))
                self._run_at(_NOW + _DAY)
                counts = [self._get_count(core) for core in (_PATTERN1_CORE, self._SIZE_EST_CORE)]
                self.assertEqual(counts, [8, 8])

    def test_a_run_cut_short_leaves_every_row_it_did_not_take_to_the_next_run(self) -> None:
        first = _NOW - timedelta(hours=2)
        rows = [
            ("time is up before the first row", 0),
            ("time is up inside a group of rows with one stamp", 1),
        ]
        for name, looks_in_time in rows:
            with self.subTest(name):
                self._reset()
                self.db.outcomes = [
                    _get_outcome(_PYTHON, at) for at in (first,) * 4 + (first + _MINUTE,) * 3
                ]
                self.db.overages = _get_overages(first + timedelta(seconds=30), 3)
                clock = itertools.chain([False] * looks_in_time, itertools.repeat(True))
                self._run_at(_NOW, _phase_deadline_exceeded=lambda clock=clock: next(clock))
                self._run_at(
                    _NOW + timedelta(hours=1), _phase_deadline_exceeded=lambda: False
                )
                counts = [self._get_count(core) for core in (_PATTERN1_CORE, _BUDGET_CORE)]
                self.assertEqual(counts, [7, 3])

    def test_a_batch_of_excluded_rows_moves_the_position_to_its_last_row(self) -> None:
        self.db.outcomes = [
            {**row, "attribution_source": "agent-id-missing"}
            for row in _get_spike(_PYTHON, _NOW - timedelta(hours=2))
        ]
        self._run_at(_NOW)
        self.assertEqual(self.db.position, self.db.outcomes[-1]["record_ts"])


def _read_unreachable_history() -> dict | None:
    refusal = pgdw.psycopg.OperationalError("connection refused")
    with mock.patch.object(pgdw.psycopg, "connect", side_effect=refusal):
        return pgdw.read_learning_log_signatures()


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestAggregatorUnreadableHistory(_SignalDbRun):
    """Stored counts that could not be read are never taken for an empty table: the upsert
    replaces a stored frequency, so a run without them would write the batch count alone."""

    def setUp(self) -> None:
        super().setUp()
        self.signature = f"{_PATTERN1_CORE}|{_PYTHON}"
        self.log.put_row(self.signature, "identified")
        self.log.rows[self.signature]["frequency"] = 40
        self.db.outcomes = _get_spike(_PYTHON, _NOW - timedelta(hours=2))

    def test_the_run_writes_no_count_and_leaves_its_rows_to_the_next_run(self) -> None:
        position = self.db.position
        stderr = self._run_at(_NOW, _pg_read_learning_log_signatures=_read_unreachable_history)
        self.assertEqual((self._get_count(_PATTERN1_CORE), self.db.position), (40, position))
        self.assertEqual((self.log.upserts, self.status), ([], agg.EXIT_HISTORY_UNREADABLE))
        self.assertIn("history-unreadable", stderr)
        self._run_at(_NOW + timedelta(hours=1))
        self.assertEqual((self._get_count(_PATTERN1_CORE), self.status), (43, agg.EXIT_OK))

    def test_a_failed_read_ahead_of_the_status_sweep_moves_no_status_and_counts_once(self) -> None:
        reads = iter([self.log.read, _read_unreachable_history])
        self._run_at(_NOW, _pg_read_learning_log_signatures=lambda: next(reads)())
        self.assertEqual(self.log.get_status(self.signature), "identified")
        self.assertEqual(self.status, agg.EXIT_HISTORY_UNREADABLE)
        self._run_at(_NOW + timedelta(hours=1))
        self.assertEqual((self._get_count(_PATTERN1_CORE), self.status), (43, agg.EXIT_OK))

    def test_the_process_ends_with_that_status_when_no_database_answers(self) -> None:
        env = {
            "PATH": os.environ.get("PATH", os.defpath),  # the driver finds libpq through it
            "HOME": str(self.scratch), "GA_DATA_ROOT": str(self.scratch),
            "PGHOST": str(self.scratch), "PYTHONPATH": os.pathsep.join(filter(None, sys.path)),
        }
        run = subprocess.run(
            [sys.executable, str(_HOOKS_DIR / "learning-aggregator.py")],
            env=env, capture_output=True, text=True, check=False,
        )
        self.assertEqual(run.returncode, agg.EXIT_HISTORY_UNREADABLE, run.stderr)


class _FakeAuditQueue:
    """core.audit_queue behind psycopg.connect: rows are kept at their commit, and the step
    named by `failing_step` is refused as a server that went away refuses it."""

    def __init__(self, failing_step: str | None) -> None:
        self.failing_step = failing_step
        self.paths: list[str] = []
        self._sent: list[str] = []

    def _reach(self, step: str) -> None:
        if step == self.failing_step:
            raise pgdw.psycopg.OperationalError("server closed the connection unexpectedly")

    def connect(self, *_args: object, **_options: object) -> contextlib.AbstractContextManager:
        self._reach("connect")
        self._sent = []
        return contextlib.nullcontext(self)

    def cursor(self) -> contextlib.AbstractContextManager:
        return contextlib.nullcontext(self)

    def execute(self, *_args: object) -> None:
        """The failure record's own insert: another table."""

    def executemany(self, _sql: str, rows: list[dict]) -> None:
        self._sent = [row["excluded_path"] for row in rows]

    def commit(self) -> None:
        self._reach("commit")
        self.paths += self._sent


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestAuditQueuePosition(unittest.TestCase):
    """The audit-queue position moves only past lines the database holds."""

    def test_a_batch_the_database_did_not_store_is_sent_again_and_stored_once(self) -> None:
        paths = ["pg:2026-10-05T04:30:00+00:00:unknown:feature", "pg:2026-10-05T04:31:00+00:00::doc"]
        for failing_step in ("connect", "commit"):
            with self.subTest(failing_step), tempfile.TemporaryDirectory() as scratch:
                queue = _FakeAuditQueue(failing_step)
                with mock.patch.multiple(
                    agg, HAS_PG_DUALWRITE=True, AUDIT_QUEUE_FILE=f"{scratch}/audit-queue.txt",
                    AUDIT_QUEUE_PG_OFFSET_FILE=f"{scratch}/audit-queue-pg-offset",
                ), mock.patch.object(pgdw.psycopg, "connect", queue.connect), \
                        mock.patch.object(pgdw, "RETRY_BACKOFF_SEC", 0), \
                        contextlib.redirect_stderr(io.StringIO()):
                    for path in paths:
                        agg._append_audit_queue(path, "legacy_unknown")
                    pushed = [agg._sync_audit_queue_to_pg()]
                    queue.failing_step = None
                    pushed += [agg._sync_audit_queue_to_pg() for _ in range(2)]
                self.assertEqual((pushed, queue.paths), ([0, 2, 0], paths))


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestPositionWrite(unittest.TestCase):
    """A stored position names one instant, so a time without a zone is refused."""

    def test_a_position_without_a_zone_is_refused_before_any_connect(self) -> None:
        connect = mock.Mock()
        rows = [("a time without a zone", _NOW.replace(tzinfo=None)), ("no time", None)]
        with mock.patch.object(pgdw, "psycopg", SimpleNamespace(connect=connect)), \
                contextlib.redirect_stderr(io.StringIO()):
            for name, position in rows:
                with self.subTest(name), self.assertRaisesRegex(ValueError, "last_processed_ts"):
                    pgdw.update_aggregator_state("learning-aggregator", position)
        connect.assert_not_called()


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestAggregatorAndIntakeAgree(_AggregatorRun):
    """The aggregator's status sweep and the daemon's intake re-check read one pair and
    evaluate pending at its end, the day anchor: on one UTC day both reach the same verdict
    from the same rates, whatever instant each runs at."""

    def test_a_stopless_spawn_started_in_the_grace_before_the_anchor_is_pending_all_day(
        self,
    ) -> None:
        import daemon_cycle as dc
        from _pg_seal import seal_pg_reach

        day = _WINDOWS.end
        late_id = _get_agent_ids("late", 1, is_floor=True)[0]
        late = _get_spawn(late_id, day - timedelta(hours=1), session_id="c-late",
                          has_subagent_stop=False)
        spawns = _get_emit_failure_spawns(_WINDOWS)
        spawns.remove(next(s for s in spawns if s.started_at >= _WINDOWS.start.confirmation
                           and s.outcomes))
        fixture = (_WINDOWS.start.baseline, {_PYTHON: [*spawns, late], _SHELL: []})
        signature = f"{_EMIT_FAILURE_CORE}|{_PYTHON}"
        pattern = _get_intake_pattern(dc, _EMIT_FAILURE_CORE, sig.METRIC_EMIT_FAILURE, 1)
        rows = [
            ("aggregator and intake just after the anchor", day + timedelta(minutes=5)),
            ("aggregator and intake just before the next anchor",
             day + timedelta(hours=23, minutes=55)),
        ]
        reach = seal_pg_reach(self)
        with mock.patch.object(pgdw, "_read_spawn_facts", lambda *_args, **_options: fixture):
            for name, instant in rows:
                with self.subTest(name):
                    self.log = _FakeLearningLog()
                    self.log.put_row(signature, "identified")
                    floors: list[sig.FloorResult] = []

                    def _read_floors(agents, windows, evaluated_at, floors=floors):
                        read = pgdw.read_pattern_floors(agents, windows, evaluated_at)
                        floors.append(read[(_PYTHON, sig.METRIC_EMIT_FAILURE)])
                        return read

                    self._run(window=[], read_floors=_read_floors, now=instant)
                    with mock.patch.object(dc.pg_access, "HAS_PG_PATTERN_READ", True), \
                            mock.patch.object(dc.pg_access, "_pg_read_pattern_floors", _read_floors), \
                            mock.patch.object(dc.clock, "_get_utc_now", lambda at=instant: at), \
                            mock.patch.object(dc.loop_emit, "_invoke_pg_helper", lambda envelope: True), \
                            contextlib.redirect_stderr(io.StringIO()):
                        kept = dc.drop_pair_failing_patterns(_PYTHON, [pattern])
                    self.assertEqual(
                        [(f.verdict, f.confirmation, f.pending) for f in floors],
                        [(sig.VERDICT_FAIL, sig.WindowCount(9, 4, 4), 1)] * 2,
                    )
                    self.assertEqual((self.log.get_status(signature), kept), ("dormant", []))
        self.assertEqual(reach, [])

    def test_both_actors_read_one_pair_on_one_utc_day(self) -> None:
        import daemon_cycle as dc
        from _pg_seal import seal_pg_reach

        day = _WINDOWS.end
        aggregated_at, rechecked_at = day + timedelta(minutes=5), day + timedelta(hours=23, minutes=55)
        provenance_start = _WINDOWS.start.baseline
        fixture = (provenance_start, {_PYTHON: _get_passing_spawns(_WINDOWS)})
        log = _FakeLearningLog()
        # re-entered from 'dormant' on a new pair today: the anchor gates no 'identified' row
        log.put_row(f"{_BUDGET_CORE}|{_PYTHON}", "identified", day + timedelta(minutes=1))
        log.put_row(f"{_EMIT_FAILURE_CORE}|{_PYTHON}", "identified")
        daemon_floors: list[dict] = []

        def _read_daemon_floors(agents, windows, evaluated_at):
            daemon_floors.append(pgdw.read_pattern_floors(agents, windows, evaluated_at))
            return daemon_floors[-1]

        reach = seal_pg_reach(self)
        with mock.patch.object(pgdw, "_read_spawn_facts", lambda *_args, **_options: fixture), \
                mock.patch.object(agg, "_pg_put_learning_pattern_status", log.put_status), \
                mock.patch.object(dc.pg_access, "HAS_PG_PATTERN_READ", True), \
                mock.patch.object(dc.pg_access, "_pg_read_pattern_floors", _read_daemon_floors), \
                mock.patch.object(dc.clock, "_get_utc_now", lambda: rechecked_at), \
                mock.patch.object(dc.loop_emit, "_invoke_pg_helper", lambda envelope: True), \
                contextlib.redirect_stderr(io.StringIO()):
            windows = sig.get_pair_windows(aggregated_at)
            aggregator_floors = agg._get_keyed_floors({_PYTHON}, windows, windows.end)
            agg._put_pair_statuses(log.read(), set(), aggregator_floors, windows)
            patterns = [
                _get_intake_pattern(dc, core, key, row["id"])
                for core, key, row in (
                    (_BUDGET_CORE, sig.METRIC_BUDGET_OVERAGE, log.rows[f"{_BUDGET_CORE}|{_PYTHON}"]),
                    (_EMIT_FAILURE_CORE, sig.METRIC_EMIT_FAILURE,
                     log.rows[f"{_EMIT_FAILURE_CORE}|{_PYTHON}"]),
                )
            ]
            kept = dc.drop_pair_failing_patterns(_PYTHON, patterns)

        self.assertEqual(reach, [])
        self.assertEqual(
            {(core, agent): floor for (core, agent), floor in aggregator_floors.items()},
            {(core, _PYTHON): daemon_floors[0][(_PYTHON, key)]
             for core, key in ((_BUDGET_CORE, sig.METRIC_BUDGET_OVERAGE),
                               (_EMIT_FAILURE_CORE, sig.METRIC_EMIT_FAILURE))},
        )
        statuses = {core: log.get_status(f"{core}|{_PYTHON}") for core in (_BUDGET_CORE, _EMIT_FAILURE_CORE)}
        self.assertEqual(statuses, {_BUDGET_CORE: "identified", _EMIT_FAILURE_CORE: "dormant"})
        self.assertEqual([pattern.metric_key for pattern in kept], [sig.METRIC_BUDGET_OVERAGE])


def _get_emit_failure_spawns(windows: sig.PairWindows) -> list[sig.SpawnFacts]:
    """The passing fixture under emit_failure: each overage event becomes a synthesized
    outcome, each quiet spawn a killed one — the guardrail's leg, no primary event."""
    synthesized = ({"attribution_source": "completion-synthesized"},)
    return [
        s._replace(overage_rows=0, has_subagent_stop=s.overage_rows > 0,
                   outcomes=synthesized if s.overage_rows else ())
        for s in _get_passing_spawns(windows)
    ]


def _get_intake_pattern(dc: ModuleType, core: str, metric_key: str, row_id: int):
    return dc.Pattern(
        date=f"{_WINDOWS.end:%Y-%m-%d}", label=core, frequency="1", agent=_PYTHON,
        status="identified", tier="user-pending",
        raw_line=f"pg:learning_log:{row_id}:{core}|{_PYTHON}", row_id=row_id, metric_key=metric_key,
    )


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestOutcomeWindowReadFailure(unittest.TestCase):
    """The window read reports an outage as None; the batch read keeps its empty fallback."""

    def test_a_read_failure_is_none_for_the_window_and_empty_for_the_batch(self) -> None:
        def _refuse(*_args: object, **_kwargs: object) -> None:
            raise OSError("connection refused")

        with mock.patch.object(pgdw, "psycopg", SimpleNamespace(connect=_refuse)), \
                contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertIsNone(pgdw.read_outcome_window(0.0))
            self.assertEqual(pgdw.read_outcomes_since(0.0), [])
        self.assertIn('"op":"read_outcome_window"', err.getvalue())


def _get_outcome_body(header: tuple[str, ...], summary: str) -> str:
    """A body in track-outcome.sh's BODY_MD layout: bullet header, then sections."""
    bullets = "\n".join(("- **Agent**: glass-atrium-dev-python", *header))
    sections = f"## Summary\n\n{summary}\n\n## Lesson\n\n(not recorded)\n"
    return f"# Outcome Record\n\n{bullets}\n\n{sections}"


class _NonCommittingConn:
    """Hand the read an open transaction; its context exit neither commits nor closes."""

    def __init__(self, conn: object) -> None:
        self._conn = conn

    def __enter__(self) -> _NonCommittingConn:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def cursor(self):  # noqa: ANN201 — real psycopg cursor, type lives upstream
        return self._conn.cursor()

    def execute(self, *args: object):
        return self._conn.execute(*args)

    def commit(self) -> None:
        """No commit: the fixture's rollback takes a writer's row back too."""


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestPatternFloorReadLivePg(unittest.TestCase):
    """The window read's SQL over seeded rows of the four source tables; skips off the runner."""

    _AGENT = "glass-atrium-dev-python"
    _SPOOL = "inject-scope-rules.manifest.log.20261005T060000Z.4343.spool"

    def setUp(self) -> None:
        from _pg_seal import get_ephemeral_connection

        self.conn = get_ephemeral_connection()
        self.addCleanup(self.conn.close)
        self.addCleanup(self.conn.rollback)
        self.windows = sig.get_pair_windows(_NOW)
        with self.conn.cursor() as cur:
            cur.execute("SELECT count(*) FROM core.spawn_manifest")
            self.assertEqual(cur.fetchone()[0], 0, "core.spawn_manifest must start empty")
        patcher = mock.patch.object(
            pgdw, "psycopg", SimpleNamespace(connect=lambda *a, **k: _NonCommittingConn(self.conn))
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _put_spawn(self, offset: int, agent_id: str | None, started_at: datetime,
                   *, agent_type: str = _AGENT, session_id: str | None = "s",
                   exposure: tuple[object, ...] | None = None, conn: object = None) -> None:
        """`exposure` None → the pre-field insert, the one a pre-exposure schema takes."""
        columns, values = "", ()
        if exposure is not None:
            columns, values = ", arm, salt_id, delivered, delivered_hash", exposure
        with (conn or self.conn).cursor() as cur:
            cur.execute(
                "INSERT INTO core.spawn_manifest (spool, line_offset, agent_id, agent_type, session_id, "
                f" started_at, ctx_bytes, blocks{columns}) VALUES (%s, %s, %s, %s, %s, %s, 0, ''"
                f"{', %s' * len(values)})",
                (self._SPOOL, offset, agent_id, agent_type, session_id, started_at, *values),
            )

    def _put_overages(self, agent_id: str, count: int) -> None:
        with self.conn.cursor() as cur:
            for index in range(count):
                cur.execute(
                    "INSERT INTO core.budget_overages (agent_id, agent_type, tool_use_count, budget, "
                    " crossed_pct) VALUES (%s, %s, %s, 40, 70)",
                    (agent_id, self._AGENT, 28 + index),
                )

    def _put_stop(self, agent_id: str, event_ts: datetime) -> None:
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO core.agent_events (event_ts, event_name, agent_id, agent_type) "
                "VALUES (%s, 'SubagentStop', %s, %s)",
                (event_ts, agent_id, self._AGENT),
            )

    def _put_outcome(self, agent_id: str, record_ts: datetime, attribution: str, result: str,
                     *, grader_verdict: str | None = None, body_md: str | None = None,
                     outcome_id: int | None = None) -> None:
        """`outcome_id` None → the id the sequence assigns."""
        columns, values = "", ()
        if outcome_id is not None:
            columns, values = "id, ", (outcome_id,)
        with self.conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO core.outcomes ({columns}record_ts, agent, task_type, result, summary, "
                f' attribution_source, agent_id, grader_verdict, body_md) VALUES ({"%s, " * len(values)}%s, %s, '
                ' \'feature\'::core."TaskType", %s::core."OutcomeResult", \'s2f fixture\', %s, %s, '
                ' %s::core."GraderVerdict", %s)',
                (*values, record_ts, self._AGENT, result, attribution, agent_id, grader_verdict, body_md),
            )

    def _seed(self) -> None:
        w = self.windows
        # a session-less MANIFEST line before the provenance start → counted on no side
        early = _get_agent_ids("live-early", 1, is_floor=True)
        self._put_spawn(9, early[0], w.start.baseline + timedelta(hours=12), session_id=None)
        self._put_spawn(0, "prov", w.start.baseline + _DAY, agent_type="glass-atrium-dev-shell")
        base_floor = _get_agent_ids("live-base", 2, is_floor=True)
        base_reference = _get_agent_ids("live-ref", 1, is_floor=False)
        detection = _get_agent_ids("live-det", 3, is_floor=True)
        self._put_spawn(1, base_floor[0], w.start.baseline + 10 * _DAY)
        self._put_overages(base_floor[0], 3)
        self._put_spawn(2, base_floor[1], w.start.baseline + 11 * _DAY)
        self._put_stop(base_floor[1], w.start.baseline + 11 * _DAY)
        self._put_spawn(3, base_reference[0], w.start.baseline + 12 * _DAY)
        self._put_overages(base_reference[0], 1)
        for offset, (agent_id, session) in enumerate(zip(detection, ["d0", "d0", "d1"], strict=True), 4):
            started = w.start.detection + offset * timedelta(hours=1)
            self._put_spawn(offset, agent_id, started, session_id=session)
            self._put_stop(agent_id, started + timedelta(minutes=5))
        self._put_overages(detection[0], 2)
        self._put_outcome(detection[1], w.start.detection + _DAY, "completion-synthesized", "done_with_concerns")
        self._put_outcome(detection[2], w.start.detection + 2 * _DAY, "hook-input", "fail")
        self._put_spawn(7, None, w.start.confirmation + _DAY, session_id="c0")
        self._put_spawn(8, "other-agent", w.start.confirmation + _DAY, agent_type="glass-atrium-dev-shell")
        self._put_overages("other-agent", 1)

    def test_the_window_read_returns_the_expected_per_agent_counts(self) -> None:
        self._seed()
        rows = [
            ("budget_overage", sig.WindowCount(2, 1, 1), sig.WindowCount(3, 1, 1)),
            ("emit_failure", sig.WindowCount(2, 0, 0), sig.WindowCount(3, 1, 1)),
        ]
        for metric_key, baseline, detection in rows:
            with self.subTest(metric_key):
                floor = pgdw.read_pattern_floor(self._AGENT, metric_key, self.windows, _NOW)
                self.assertIsNotNone(floor)
                self.assertEqual(floor.baseline, baseline)
                self.assertEqual(floor.detection, detection)
                self.assertEqual(floor.confirmation, sig.WindowCount(0, 0, 0))
                self.assertEqual(floor.unjoinable, 1)
                self.assertEqual(floor.verdict, sig.VERDICT_FAIL)

    def test_the_read_groups_a_continuation_by_its_stop_time_and_tool_use(self) -> None:
        first, continuation = _get_agent_ids("live-task", 2, is_floor=True)
        first_at = self.windows.start.detection + _DAY
        stopped_at = first_at + 20 * _MINUTE
        self._put_spawn(20, first, first_at, session_id="t0")
        self._put_stop(first, stopped_at)
        self._put_outcome(first, stopped_at, "hook-input", "done", body_md=f"{_TOOL_USE}30\n")
        self._put_spawn(21, continuation, stopped_at + 5 * _MINUTE, session_id="t0")
        self._put_stop(continuation, stopped_at + 25 * _MINUTE)
        self._put_outcome(
            continuation, stopped_at + 25 * _MINUTE, "hook-input", "done",
            body_md=f"{_TOOL_USE}15\n",
        )
        rows = [
            ("one task inside W", timedelta(hours=1), sig.WindowCount(1, 1, 1)),
            ("one task per spawn at W = 0", timedelta(0), sig.WindowCount(2, 0, 0)),
        ]
        for name, window, expected in rows:
            with self.subTest(name), mock.patch.dict(os.environ, {"SUBAGENT_TOOL_BUDGET": "40"}):
                floor = pgdw.read_pattern_floor(
                    self._AGENT, "budget_overage", self.windows, _NOW, redelegation_window=window
                )
                self.assertIsNotNone(floor)
                self.assertEqual(floor.detection, expected)

    def test_the_read_takes_task_members_from_before_and_after_the_windows(self) -> None:
        """A continuation started after windows.end counts in its first spawn's window; one of a
        spawn started before windows.start.baseline counts nowhere."""
        w = self.windows
        tail_first, head_cont = _get_agent_ids("live-edge", 2, is_floor=True)
        for offset, (agent_id, session, started_at, overage_rows) in enumerate((
            (tail_first, "t-tail", w.end - 40 * _MINUTE, 0),
            ("live-edge-tail-cont", "t-tail", w.end + 5 * _MINUTE, 1),
            ("live-edge-head-prior", "t-head", w.start.baseline - 30 * _MINUTE, 0),
            (head_cont, "t-head", w.start.baseline + 5 * _MINUTE, 1),
        ), 30):
            self._put_spawn(offset, agent_id, started_at, session_id=session)
            self._put_stop(agent_id, started_at + 30 * _MINUTE)
            self._put_overages(agent_id, overage_rows)
        rows = [
            ("one task each inside W", timedelta(hours=1),
             sig.WindowCount(1, 1, 1), sig.WindowCount(0, 0, 0)),
            ("one task per spawn at W = 0", timedelta(0),
             sig.WindowCount(1, 0, 0), sig.WindowCount(1, 1, 1)),
        ]
        for name, window, confirmation, baseline in rows:
            with self.subTest(name), mock.patch.dict(os.environ, {"SUBAGENT_TOOL_BUDGET": "40"}):
                floor = pgdw.read_pattern_floor(
                    self._AGENT, "budget_overage", w, _NOW, redelegation_window=window
                )
                self.assertIsNotNone(floor, "the floor read failed — see the stderr op line")
                self.assertEqual(
                    (floor.confirmation, floor.baseline, floor.unjoinable, floor.pending),
                    (confirmation, baseline, 0, 0),
                )

    def test_the_spawn_read_returns_each_spawns_exposure_fields(self) -> None:
        started = self.windows.start.confirmation + _DAY
        rows = [("live-treated", _TREATED), ("live-control", _CONTROL), ("live-pre-field", None)]
        for offset, (agent_id, exposure) in enumerate(rows):
            self._put_spawn(offset, agent_id, started + offset * _MINUTE, exposure=exposure)

        _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)

        self.assertEqual(
            {spawn.agent_id: _get_exposure(spawn) for spawn in spawns[self._AGENT]},
            {"live-treated": _TREATED, "live-control": _CONTROL, "live-pre-field": _PRE_FIELD},
        )

    def test_the_spawn_read_keeps_each_outcomes_verdict_beside_its_own_attribution_in_id_order(
        self,
    ) -> None:
        started = self.windows.start.confirmation + _DAY
        self._put_spawn(0, "live-graded", started)
        # stored out of id order → only the read's own ordering can line the rows up by id
        stored = [
            (900_003, "hook-input", "verified_fail"),
            (900_001, "completion-synthesized", "verified_pass"),
            (900_002, "structuredoutput-completion", "unverified"),
        ]
        for minutes, (outcome_id, attribution, verdict) in enumerate(stored, 1):
            self._put_outcome("live-graded", started + minutes * _MINUTE, attribution, "done",
                              grader_verdict=verdict, outcome_id=outcome_id)

        _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)

        [spawn] = spawns[self._AGENT]
        self.assertEqual(spawn.outcomes, tuple(
            {"attribution_source": attribution, "grader_verdict": verdict}
            for _, attribution, verdict in sorted(stored)
        ))

    def test_an_ungraded_outcome_reads_its_verdict_as_none_with_the_key_present(self) -> None:
        started = self.windows.start.confirmation + _DAY
        self._put_spawn(0, "live-ungraded", started)
        self._put_outcome("live-ungraded", started + _MINUTE, "hook-input", "done")

        _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)

        [spawn] = spawns[self._AGENT]
        self.assertEqual(spawn.outcomes, ({"attribution_source": "hook-input", "grader_verdict": None},))

    def test_the_spawn_read_gives_one_unit_per_agent_id_placed_by_its_earliest_row(self) -> None:
        """SubagentStart fires on every activation, so each resume adds a MANIFEST row."""
        w = self.windows
        shell = "glass-atrium-dev-shell"
        first_at = w.start.confirmation + _DAY
        pre_window_at = w.start.baseline - _DAY
        rows = [
            ("two rows of one agent_id give one unit with the first row's session",
             [("live-twice", self._AGENT, first_at, "s0"),
              ("live-twice", self._AGENT, first_at + _DAY, "s1")],
             [(self._AGENT, "live-twice", first_at, "s0", 2)]),
            ("a resumed pre-window agent keeps its pre-window start",
             [("live-pre", self._AGENT, pre_window_at, "s0"),
              ("live-pre", self._AGENT, first_at, "s0")],
             [(self._AGENT, "live-pre", pre_window_at, "s0", 2)]),
            ("a two-type agent_id is one unit under its first type",
             [("live-two-type", shell, first_at, "s0"),
              ("live-two-type", self._AGENT, first_at + _DAY, "s0")],
             [(shell, "live-two-type", first_at, "s0", 2)]),
            ("unknown ids are never merged into one unit",
             [(None, self._AGENT, first_at, "s0"), (None, self._AGENT, first_at + _DAY, "s1")],
             [(self._AGENT, None, first_at, "s0", 1), (self._AGENT, None, first_at + _DAY, "s1", 1)]),
        ]
        for name, manifest_rows, expected in rows:
            with self.subTest(name), self.conn.transaction(force_rollback=True):
                for offset, (agent_id, agent_type, started_at, session_id) in enumerate(manifest_rows):
                    self._put_spawn(offset, agent_id, started_at, agent_type=agent_type,
                                    session_id=session_id, exposure=_CONTROL)
                    if agent_id is not None:
                        self._put_stop(agent_id, started_at + 5 * _MINUTE)

                _, spawns = pgdw._read_spawn_facts([self._AGENT, shell], w)

                self.assertEqual(
                    [(agent_type, s.agent_id, s.started_at, s.session_id, s.activations)
                     for agent_type in sorted(spawns) for s in spawns[agent_type]],
                    expected,
                )

    def test_a_unit_is_delivered_only_when_every_activation_carried_one_hash(self) -> None:
        """Treatment counts the every-activation value, control the any-activation value."""
        other_hash = hashlib.sha256(b"other canary text\n").hexdigest()
        undelivered = (1, _SALT_ID, False, None)
        rows = [
            ("every activation delivered with one hash", [_TREATED, _TREATED],
             (True, True, _TREATED[3])),
            ("an undelivered resume activation", [_TREATED, undelivered], (False, True, _TREATED[3])),
            ("a resume activation delivered without a hash", [_TREATED, (1, _SALT_ID, True, None)],
             (False, True, _TREATED[3])),
            ("activations delivered with two hashes", [_TREATED, (*_TREATED[:3], other_hash)],
             (False, True, None)),
            ("no activation delivered", [_CONTROL, _CONTROL], (False, False, None)),
            ("a single pre-field activation", [None], (None, None, None)),
        ]
        started = self.windows.start.confirmation + _DAY
        for name, exposures, expected in rows:
            with self.subTest(name), self.conn.transaction(force_rollback=True):
                for offset, exposure in enumerate(exposures):
                    self._put_spawn(offset, "live-unit", started + offset * _MINUTE, exposure=exposure)

                _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)

                (spawn,) = spawns[self._AGENT]
                self.assertEqual(
                    (spawn.is_delivered, spawn.is_any_delivered, spawn.delivered_hash), expected
                )

    def test_an_unknown_id_activation_reads_delivered_as_a_one_activation_known_unit_does(
        self,
    ) -> None:
        rows = [
            ("delivered with its hash", _TREATED),
            ("delivered without a hash", (1, _SALT_ID, True, None)),
            ("not delivered", _CONTROL),
            ("pre-field", None),
        ]
        started = self.windows.start.confirmation + _DAY
        for name, exposure in rows:
            with self.subTest(name), self.conn.transaction(force_rollback=True):
                self._put_spawn(0, "live-single", started, exposure=exposure)
                self._put_spawn(1, None, started + _MINUTE, exposure=exposure)

                _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)

                known, unknown = (
                    (s.is_delivered, s.is_any_delivered, s.delivered_hash)
                    for s in spawns[self._AGENT]
                )
                self.assertEqual(unknown, known)

    def test_a_schema_without_the_exposure_columns_reads_its_spawns_unexposed(self) -> None:
        from _pg_seal import get_connection

        # Built by live-pg-ephemeral.bats up to the migration adding the exposure columns.
        absent = get_connection("spawn_manifest_exposure_absent")
        self.addCleanup(absent.close)
        self.addCleanup(absent.rollback)
        with absent.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'core'"
                " AND table_name = 'spawn_manifest' AND column_name = 'delivered'"
            )
            self.assertEqual(cur.fetchone()[0], 0, "the exposure columns are present")
        started = self.windows.start.confirmation + _DAY
        self._put_spawn(0, "live-absent", started, conn=absent)

        with mock.patch.object(
            pgdw, "psycopg", SimpleNamespace(connect=lambda *a, **k: _NonCommittingConn(absent))
        ):
            _, spawns = pgdw._read_spawn_facts([self._AGENT], self.windows)
            floor = pgdw.read_pattern_floor(self._AGENT, "budget_overage", self.windows, _NOW)

        self.assertEqual([_get_exposure(spawn) for spawn in spawns[self._AGENT]], [_PRE_FIELD])
        self.assertIsNotNone(floor, "the floor read failed on the pre-exposure schema")

    def test_the_set_read_gives_each_agent_the_floors_of_its_own_read(self) -> None:
        self._seed()
        agents = [self._AGENT, "glass-atrium-dev-shell"]
        floors = pgdw.read_pattern_floors(agents, self.windows, _NOW)
        expected = {
            (agent, key): pgdw.read_pattern_floor(agent, key, self.windows, _NOW)
            for agent in agents for key in sig.METRIC_KEYS
        }
        self.assertEqual(floors, expected)
        self.assertNotEqual(expected[(agents[0], "budget_overage")],
                            expected[(agents[1], "budget_overage")])

    def test_the_evidence_read_gives_each_triggering_spawn_its_own_outcome_facts(self) -> None:
        w = self.windows
        self._put_spawn(0, "prov", w.start.baseline + _DAY, agent_type="glass-atrium-dev-shell")
        graded, ungraded = "live-evidence-graded", "live-evidence-ungraded"
        for offset, agent_id in enumerate((graded, ungraded), 1):
            started = w.start.confirmation + offset * _DAY
            self._put_spawn(offset, agent_id, started, session_id=f"c{offset}")
            self._put_stop(agent_id, started + timedelta(minutes=5))
            self._put_overages(agent_id, 1)
        recorded = w.start.confirmation + 3 * _DAY
        self._put_outcome(graded, recorded, "hook-input", "fail", grader_verdict="verified_fail",
                          body_md=_get_outcome_body((f"{_TOOL_USE}37 declared=30",), "fixture"))
        self._put_outcome(graded, recorded + _MINUTE, "hook-input", "done", grader_verdict="verified_pass",
                          body_md=_get_outcome_body((f"{_TOOL_USE}12",), "fixture"))
        self._put_outcome(ungraded, recorded + 2 * _MINUTE, "hook-input", "done",
                          body_md=_get_outcome_body((), "fixture"))

        evidence = pgdw.read_pattern_evidence(self._AGENT, self.windows, _NOW)

        self.assertIsNotNone(evidence, "the evidence read failed — see the stderr op line")
        facts = {
            spawn.agent_id: (spawn.verified_fail_rows, spawn.tool_use_actual)
            for spawn in evidence["budget_overage"].triggering
        }
        self.assertEqual(facts, {graded: (1, 37), ungraded: (0, None)})

    def test_the_evidence_read_takes_tool_use_from_the_header_line_only(self) -> None:
        recorder_line = f"{_TOOL_USE}12 declared=30"
        oversized = "9" * 40
        rows = [
            ("a literal only in Summary with no recorder line stays unrecorded",
             ("- **Correlation ID**: c-1",), f"{_TOOL_USE}88", None),
            ("a CID line spoofing the literal ahead of the recorder line loses",
             (f"- **Correlation ID**: {_TOOL_USE}999", recorder_line), "fixture", 12),
            ("a Files line spoofing the literal ahead of the recorder line loses",
             (f"- **Files**: a.py, {_TOOL_USE}999", recorder_line), "fixture", 12),
            ("an oversized digit run in agent text leaves the read intact",
             (), f"{_TOOL_USE}{oversized}", None),
            ("an oversized recorder value is read, not fatal",
             (f"{_TOOL_USE}{oversized[:12]}",), "fixture", 999_999_999_999),
        ]
        prov_started = self.windows.start.baseline + _DAY
        self._put_spawn(0, "prov", prov_started, agent_type="glass-atrium-dev-shell")
        started = self.windows.start.confirmation + _DAY
        for offset, (name, header, summary, expected) in enumerate(rows, 1):
            agent_id = f"live-evidence-row-{offset}"
            # a savepoint per row: no row's outcome reaches another row's read
            with self.subTest(name), self.conn.transaction(force_rollback=True):
                self._put_spawn(offset, agent_id, started, session_id=f"c{offset}")
                self._put_stop(agent_id, started + timedelta(minutes=5))
                self._put_overages(agent_id, 1)
                self._put_outcome(agent_id, started + _DAY, "hook-input", "done",
                                  body_md=_get_outcome_body(header, summary))

                evidence = pgdw.read_pattern_evidence(self._AGENT, self.windows, _NOW)

                self.assertIsNotNone(evidence, "the evidence read failed — see stderr")
                (spawn,) = evidence["budget_overage"].triggering
                self.assertEqual(spawn.tool_use_actual, expected)


    def test_the_side_reads_take_the_rows_after_the_window_start_up_to_its_end(self) -> None:
        since, until = _NOW - _DAY, _NOW
        tick = timedelta(microseconds=1)
        body = _get_outcome_body((f"{_TOOL_USE}41 declared=20",), "s2f fixture")
        rows = [
            ("at-start", since), ("after-start", since + tick),
            ("at-end", until), ("after-end", until + tick),
        ]
        for agent_id, at in rows:
            self._put_outcome(agent_id, at, "hook-input", "done", body_md=body)
            with self.conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO core.budget_overages (agent_id, agent_type, tool_use_count, "
                    " budget, crossed_pct, ts) VALUES (%s, %s, 28, 40, 70, %s)",
                    (agent_id, agent_id, at),
                )
        window = agg._ReadWindow(since.timestamp(), until.timestamp())
        with mock.patch("psycopg.connect", lambda *a, **k: _NonCommittingConn(self.conn)):
            overages = agg._read_budget_overages(window)
            size_est = agg._read_size_est_pairs(window)
        self.assertEqual({row["agent_type"] for row in overages}, {"after-start", "at-end"})
        self.assertEqual({row["record_ts"] for row in size_est}, {since + tick, until})

    def test_a_stored_position_reads_back_as_the_same_instant_in_any_session_zone(self) -> None:
        position = datetime(2026, 10, 5, 6, 30, 0, 123000, tzinfo=_UTC)
        with self.conn.cursor() as cur:
            cur.execute("SET LOCAL TIME ZONE 'America/Los_Angeles'")
        with contextlib.redirect_stderr(io.StringIO()):
            pgdw.update_aggregator_state("position-probe", position, 0)
        self.assertEqual(pgdw.read_aggregator_watermark("position-probe"), position.timestamp())


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR}")
class TestLearningLogSignatureReadLivePg(unittest.TestCase):
    """The aggregator's stored-row read carries each row's id and last transition time."""

    def setUp(self) -> None:
        from _pg_seal import get_ephemeral_connection

        self.conn = get_ephemeral_connection()
        self.addCleanup(self.conn.close)
        self.addCleanup(self.conn.rollback)
        patcher = mock.patch.object(
            pgdw, "psycopg", SimpleNamespace(connect=lambda *a, **k: _NonCommittingConn(self.conn))
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_each_stored_row_reads_with_its_id_and_transition_time(self) -> None:
        transition_at = datetime(2026, 9, 20, 4, 0, tzinfo=_UTC)
        with self.conn.cursor() as cur:
            cur.execute(
                "INSERT INTO core.learning_log (discovered_date, pattern_signature, frequency, "
                " agent, status, approval_tier, last_updated, last_transition_at) "
                " VALUES ('2026-09-20', 'pair read probe|glass-atrium-dev-db', 4, "
                " 'glass-atrium-dev-db', 'identified', 'user-pending', now(), %s) RETURNING id",
                (transition_at,),
            )
            row_id = cur.fetchone()[0]
        stored = pgdw.read_learning_log_signatures()[("pair read probe", "glass-atrium-dev-db")]
        self.assertEqual((stored["id"], stored["last_transition_at"]), (row_id, transition_at))


if __name__ == "__main__":
    unittest.main()
