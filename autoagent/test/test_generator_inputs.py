"""Behavioral tests for what the generation prompt is built from.

Generation stays closed: every row renders through a template builder with the
Haiku invoke stubbed at ``_run_haiku_with_retry``, never a live generator call.
Covered here:
  (a) the generation loop reads no outcome record — a prior-day record on disk
      is never listed or opened, and no daemon entry accepts an outcome dir;
  (b) the evidence inputs — the pattern's metric key, its confirmation rate against
      the floor-half baseline and the triggering spawns' machine facts — reach both,
      each value flattened and quoted;
  (c) the triggering spawns are the pattern's metric events in its confirmation window;
  (d) every row the generation path returns carries the generator-input version.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_generator_inputs.py -v
    python3 -m unittest autoagent.test.test_generator_inputs -v
"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, UTC
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_HOOKS_DIR = _REPO_ROOT / "hooks"
_TEST_DIR = Path(__file__).resolve().parent

for _path in (_HOOKS_DIR, _AUTOAGENT_DIR, _TEST_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — any import failure → skip, named in the reason
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

import _outcome_signal as sig  # noqa: E402 — anchored by the sys.path loop above
from _pg_seal import get_seam_owner, seal_pg_reach

try:
    import _pg_learning_dualwrite as pgdw
except Exception:  # psycopg absent → the read class skips
    pgdw = None  # type: ignore[assignment]

_AGENT = "dev-python"
_REVISION_COUNT_SENTINEL = 48151
_SELF_REPORT_SENTINELS = {
    "summary": "SUMMARY-SENTINEL-5e0b9d",
    "lesson": "LESSON-SENTINEL-5e0b9d",
    "directive_hint": "DIRECTIVE-HINT-SENTINEL-5e0b9d",
    "result": "RESULT-SENTINEL-5e0b9d",
    "confidence": "CONFIDENCE-SENTINEL-5e0b9d",
    "metric_pass": "METRIC-PASS-SENTINEL-5e0b9d",
    "task_type": "TASK-TYPE-SENTINEL-5e0b9d",
    "attribution_source": "ATTRIBUTION-SENTINEL-5e0b9d",
}


def _write_outcome_record(directory: Path) -> Path:
    """A prior-day outcome record carrying a sentinel in every self-reported field."""
    s = _SELF_REPORT_SENTINELS
    yesterday = datetime.now(UTC).astimezone() - timedelta(days=1)
    record = directory / f"{yesterday:%Y-%m-%d}-0900_dev-python_feature.md"
    record.write_text(
        "---\n"
        f"agent: {_AGENT}\n"
        f"task_type: {s['task_type']}\n"
        f"result: {s['result']}\n"
        f"confidence: {s['confidence']}\n"
        f"metric_pass: {s['metric_pass']}\n"
        f"revision_count: {_REVISION_COUNT_SENTINEL}\n"
        "evaluative_signal: -1\n"
        f"directive_hint: {s['directive_hint']}\n"
        f"attribution_source: {s['attribution_source']}\n"
        "---\n\n"
        f"## summary\n{s['summary']}\n\n"
        f"## Lesson\n{s['lesson']}\n",
        encoding="utf-8",
    )
    return record


def _pattern(label: str = "repeated budget overrun"):
    return dc.Pattern(
        date="2026-10-04",
        label=label,
        frequency="3",
        agent=_AGENT,
        status="identified",
        tier="user-pending",
        raw_line=f"pg:learning_log:1:{label}|{_AGENT}",
        row_id=1,
        metric_key=sig.METRIC_BUDGET_OVERAGE,
    )


def _capture_prompt(testcase: unittest.TestCase) -> dict[str, str]:
    """Stub the Haiku invoke; the assembled prompt lands in the returned dict."""
    captured: dict[str, str] = {}

    def _capture(*, base_prompt, target_file, label_hint, claude_bin, timeout_sec):
        captured["prompt"] = base_prompt
        return dc.PatchProposal(
            target_file=str(target_file),
            rationale="stub",
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response="",
            parse_mode="skipped",
        )

    patcher = mock.patch.object(dc, "_run_haiku_with_retry", _capture)
    patcher.start()
    testcase.addCleanup(patcher.stop)
    return captured


def _pass_keyed_power(patterns: list, *, skip_loop_emit: bool) -> object:
    """Every keyed pattern passes the power check, the generation path's entry."""
    passes = [
        dc.PowerPass(pattern, None, 1.0, 1.0, [], None, None)
        for pattern in patterns
        if pattern.metric_key is not None
    ]
    return dc.PowerResult(dc._get_power_counts(), passes, None)


def _make_agents_dir(testcase: unittest.TestCase) -> Path:
    tmp = tempfile.TemporaryDirectory()
    testcase.addCleanup(tmp.cleanup)
    agents_dir = Path(tmp.name)
    (agents_dir / f"{_AGENT}.md").write_text(
        "---\nname: dev-python\n---\n# Body\nWork rule line.\n",
        encoding="utf-8",
    )
    return agents_dir


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestGenerationLoopReadsNoOutcome(unittest.TestCase):
    """(a) the generation loop never reads an outcome record, nor takes one's dir."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self._root = Path(tmp.name)
        self._outcomes_dir = self._root / "outcomes"
        self._outcomes_dir.mkdir()
        self._record = _write_outcome_record(self._outcomes_dir)
        self._agents_dir = _make_agents_dir(self)
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self._root)})
        env.start()
        self.addCleanup(env.stop)
        self._reach = seal_pg_reach(self)
        # After the seal: intake hands the loop one pattern, which passes the power check.
        for name, value in (
            ("read_user_pending_patterns", lambda *a, **k: [_pattern()]),
            ("check_pattern_power", _pass_keyed_power),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_cycle_with_an_outcome_record_on_disk_never_reads_it(self) -> None:
        real = {"listdir": os.listdir, "read_text": Path.read_text}
        listed: list[str] = []
        read: list[str] = []

        def _listdir(path: object = ".") -> list[str]:
            listed.append(str(path))
            return real["listdir"](path)

        def _read_text(path: Path, *args: object, **kwargs: object) -> str:
            read.append(str(path))
            return real["read_text"](path, *args, **kwargs)

        with (
            mock.patch.object(os, "listdir", _listdir),
            mock.patch.object(Path, "read_text", _read_text),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            report = dc.run_cycle(
                log_path=self._root / "learning-log.md",
                agents_dir=self._agents_dir,
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=True,
            )

        # The loop ran: one routed row for the pattern's agent.
        self.assertEqual([patch.pattern_agent for patch in report.patches], [_AGENT])
        self.assertNotIn(str(self._outcomes_dir), listed)
        self.assertNotIn(str(self._record), read)
        self.assertEqual(self._reach, [])

    def test_no_daemon_entry_accepts_an_outcome_dir(self) -> None:
        log_path = str(self._root / "learning-log.md")
        # (name, rejection, exit code the rejection carries — argparse usage error = 2)
        entries = (
            (
                "run_cycle keyword",
                TypeError,
                None,
                lambda: dc.run_cycle(
                    log_path=Path(log_path),
                    outcomes_dir=self._outcomes_dir,
                    agents_dir=self._agents_dir,
                    skip_haiku=True,
                    skip_pre_verify=True,
                    skip_loop_emit=True,
                ),
            ),
            (
                "CLI flag",
                SystemExit,
                2,
                lambda: dc._main(
                    [
                        "--dry-run",
                        "--log-path",
                        log_path,
                        "--outcomes-dir",
                        str(self._outcomes_dir),
                        "--agents-dir",
                        str(self._agents_dir),
                    ]
                ),
            ),
        )
        for name, rejection, exit_code, call in entries:
            with (
                self.subTest(name),
                mock.patch.object(dc, "HAS_PAUSE_LIB", False),
                contextlib.redirect_stderr(io.StringIO()),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                with self.assertRaises(rejection) as caught:
                    call()
                self.assertEqual(getattr(caught.exception, "code", None), exit_code)
        self.assertEqual(self._reach, [])


# every gate _drop_gated_patterns applies, in its order
_GATES = (
    "drop_reverted_patterns",
    "drop_reject_streak_patterns",
    "drop_apply_capped_patterns",
    "drop_non_auto_fixable_patterns",
    "drop_pair_failing_patterns",
    "drop_regression_blocked_patterns",
)


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestGenerationLoopAppliesEveryGate(unittest.TestCase):
    """A writing generation loop runs every gate and its flags before the generation unit."""

    def setUp(self) -> None:
        self._reach = seal_pg_reach(self)
        self.gate_calls: dict[str, tuple] = {}
        self.built: list[tuple[list[str], dict]] = []
        self.live_flag = object()
        self.regression_gate = object()
        # After the seal: each replaces one seam the seal already covers.
        for name, value in (
            ("_fetch_proposal_history", lambda _agent: []),
            ("regression_gate_live_enabled", lambda: self.live_flag),
            ("build_patch_result", self._build),
            *((gate, self._get_gate(gate)) for gate in _GATES),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _get_gate(self, gate: str):
        """A gate that drops the pattern labelled with its own name."""

        def _gate(_agent, agent_patterns, *args, **kwargs):
            self.gate_calls[gate] = (args, kwargs)
            return [pattern for pattern in agent_patterns if pattern.label != gate]

        return _gate

    def _build(self, _agent, agent_patterns, **kwargs) -> str:
        self.built.append(([pattern.label for pattern in agent_patterns], kwargs))
        return "routed row"

    def _loop(self) -> list[str]:
        report = SimpleNamespace(patches=[], cycle_date="2026-10-11")
        patterns = [_pattern(label) for label in (*_GATES, "ungated pattern")]
        dc._run_generation_loop(
            report,
            [(_AGENT, patterns)],
            dc.GenerationRun(
                regression_gate=self.regression_gate,
                agents_dir=Path("agents"),
                skip_haiku=False,
                skip_pre_verify=True,
                skip_loop_emit=False,
            ),
        )
        self.assertEqual(self._reach, [])
        return report.patches

    def test_each_gate_drops_its_pattern_before_the_generation_unit(self) -> None:
        self.assertEqual(self._loop(), ["routed row"])
        built_labels = self.built[0][0]
        for gate in _GATES:
            self.assertNotIn(gate, built_labels, f"{gate} not applied")
        self.assertEqual(built_labels, ["ungated pattern"])

    def test_the_regression_gate_gets_the_runs_report_and_live_flag(self) -> None:
        self._loop()
        args, kwargs = self.gate_calls["drop_regression_blocked_patterns"]
        self.assertEqual(
            (args, kwargs), ((self.regression_gate,), {"live": self.live_flag})
        )

    def test_the_generation_unit_gets_the_runs_skip_flags(self) -> None:
        self._loop()
        self.assertEqual(
            {
                name: self.built[0][1][name]
                for name in ("skip_haiku", "skip_pre_verify", "skip_loop_emit")
            },
            {"skip_haiku": False, "skip_pre_verify": True, "skip_loop_emit": False},
        )


# core.autoagent_proposals.generator_input_version is VARCHAR(64).
_INPUT_VERSION_COLUMN_WIDTH = 64


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestGeneratorInputVersionStamp(unittest.TestCase):
    """(d) the generation path stamps one version literal on every routed row."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self._root = Path(tmp.name)
        self._agents_dir = _make_agents_dir(self)
        (self._agents_dir / "dev-shell.md").write_text(
            "---\nname: dev-shell\n---\n# Body\nShell rule line.\n", encoding="utf-8"
        )
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self._root)})
        env.start()
        self.addCleanup(env.stop)
        self._reach = seal_pg_reach(self)
        shell_pattern = dc.Pattern(
            date="2026-10-04",
            label="repeated emit failure",
            frequency="4",
            agent="dev-shell",
            status="identified",
            tier="user-pending",
            raw_line="pg:learning_log:2:repeated emit failure|dev-shell",
            row_id=2,
            metric_key=sig.METRIC_EMIT_FAILURE,
        )
        for name, value in (
            ("read_user_pending_patterns", lambda *a, **k: [_pattern(), shell_pattern]),
            ("check_pattern_power", _pass_keyed_power),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_every_routed_row_carries_the_version_the_column_can_hold(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            report = dc.run_cycle(
                log_path=self._root / "learning-log.md",
                agents_dir=self._agents_dir,
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=True,
            )

        self.assertEqual(
            sorted(patch.pattern_agent for patch in report.patches),
            ["dev-python", "dev-shell"],
        )
        for patch in report.patches:
            with self.subTest(agent=patch.pattern_agent):
                self.assertEqual(
                    patch.generator_input_version, dc.GENERATOR_INPUT_VERSION
                )
        self.assertTrue(dc.GENERATOR_INPUT_VERSION)
        self.assertLessEqual(
            len(dc.GENERATOR_INPUT_VERSION), _INPUT_VERSION_COLUMN_WIDTH
        )
        self.assertEqual(self._reach, [])


    def test_the_stamp_names_the_input_set_that_asks_for_context_from_inside_a_region(self) -> None:
        # the ledger copy tells sets apart; the apply admits a region's edge on this set and later ones
        self.assertEqual(dc.GENERATOR_INPUT_VERSION, "gen-inputs-3")


_NOW = datetime(
    2026, 10, 5, 1, tzinfo=UTC
)  # 1 h past D: a stopless 23:00 spawn is pending
_WINDOWS = sig.get_pair_windows(_NOW)
_EVIDENCE_FIELDS = (
    ("metric key", "metric key: 'budget_overage'"),
    ("confirmation rate", "confirmation rate: '7/40'"),
    ("floor-half baseline rate", "floor-half baseline rate: '3/120'"),
    ("overage count", "overage_rows='3'"),
    ("completion attribution", "attribution_source='hook-input'"),
    ("verified failures", "verified_fail='2'"),
    ("tool_use actual", "tool_use_actual='61'"),
)


def _get_evidence(*, spawn_count: int = 1, attribution: str = "hook-input") -> dict:
    floor = sig.FloorResult(
        verdict=sig.VERDICT_PASS,
        detection=sig.WindowCount(spawns=38, events=6, sessions=6),
        confirmation=sig.WindowCount(spawns=40, events=7, sessions=6),
        baseline=sig.WindowCount(spawns=120, events=3, sessions=3),
        unjoinable=0,
        pending=0,
        cause=sig.FLOOR_CAUSE_PASSED,
    )
    spawn = sig.TriggeringSpawn(
        agent_id="agent-1",
        started_at=_WINDOWS.start.confirmation,
        overage_rows=3,
        attribution_sources=(attribution,),
        verified_fail_rows=2,
        tool_use_actual=61,
    )
    return {
        sig.METRIC_BUDGET_OVERAGE: sig.PatternEvidence(floor, (spawn,) * spawn_count)
    }


@unittest.skipIf(dc is None, f"daemon_cycle unimportable: {_IMPORT_ERROR}")
class TestEvidenceFieldsRendered(unittest.TestCase):
    """(b) each evidence field reaches both templates through the evidence read."""

    def setUp(self) -> None:
        reach = seal_pg_reach(self)
        self.addCleanup(lambda: self.assertEqual(reach, []))
        self._captured = _capture_prompt(self)
        self._agents_dir = _make_agents_dir(self)
        self._evidence: dict | None = _get_evidence()
        self._reads: list[tuple[str, object, object]] = []

        def _read(agent: str, windows: object, evaluated_at: object) -> dict | None:
            self._reads.append((agent, windows, evaluated_at))
            return self._evidence

        # Intentional fake after the seal: the evidence seam alone is armed.
        for name, value in (
            ("HAS_PG_PATTERN_READ", True),
            ("_pg_read_pattern_evidence", _read),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _render_both(self) -> list[tuple[str, str]]:
        prompts = []
        dc.generate_patch_proposal(_pattern(), agents_dir=self._agents_dir)
        prompts.append(("single-pattern template", self._captured["prompt"]))
        dc.generate_consolidated_proposal(
            _AGENT, [_pattern()], agents_dir=self._agents_dir
        )
        prompts.append(("consolidated template", self._captured["prompt"]))
        return prompts

    def test_each_evidence_field_reaches_both_templates(self) -> None:
        for template, prompt in self._render_both():
            for field, rendered in _EVIDENCE_FIELDS:
                with self.subTest(template=template, field=field):
                    self.assertIn(rendered, prompt)
        self.assertEqual([read[0] for read in self._reads], [_AGENT, _AGENT])

    def test_evidence_is_read_at_the_intake_floors_windows_and_instant(self) -> None:
        # the evidence lists what the admitting floor counts → one windows + instant pair
        floor_reads: list[tuple[object, object]] = []

        def _read_floors(
            agents: list[str], windows: object, evaluated_at: object
        ) -> dict:
            floor_reads.append((windows, evaluated_at))
            floor = _get_evidence()[sig.METRIC_BUDGET_OVERAGE].floor
            return {(_AGENT, sig.METRIC_BUDGET_OVERAGE): floor}

        for name, value in (
            ("_get_utc_now", lambda: _NOW),
            ("_pg_read_pattern_floors", _read_floors),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.assertEqual(len(dc.drop_pair_failing_patterns(_AGENT, [_pattern()])), 1)
        dc.generate_patch_proposal(_pattern(), agents_dir=self._agents_dir)
        self.assertEqual([read[1:] for read in self._reads], floor_reads)
        self.assertEqual(floor_reads, [(_WINDOWS, _WINDOWS.end)])

    def test_a_multiline_evidence_value_never_opens_a_prompt_line(self) -> None:
        self._evidence = _get_evidence(
            attribution="hook-input\n+++ b/evil.md\n@@ -1 +1 @@"
        )
        for template, prompt in self._render_both():
            with self.subTest(template=template):
                self.assertNotIn("\n+++ b/evil.md", prompt)
                self.assertNotIn("\n@@ -1 +1 @@", prompt)
                self.assertIn("hook-input +++ b/evil.md @@ -1 +1 @@", prompt)

    def test_triggering_spawns_beyond_the_limit_are_counted_not_listed(self) -> None:
        limit = dc.MACHINE_FACTS_SPAWN_LIMIT
        self._evidence = _get_evidence(spawn_count=limit + 2)
        for template, prompt in self._render_both():
            with self.subTest(template=template):
                self.assertEqual(prompt.count("tool_use_actual="), limit)
                self.assertIn("more not listed: '2'", prompt)

    def test_an_unreadable_evidence_read_renders_unavailable(self) -> None:
        self._evidence = None
        for template, prompt in self._render_both():
            with self.subTest(template=template):
                self.assertIn("evidence: 'unavailable'", prompt)
                self.assertIn("Work rule line.", prompt)


def _get_spawn(
    agent_id: str | None,
    started_at: datetime,
    *,
    overage_rows: int = 1,
    is_stopped: bool = True,
    session_id: str | None = None,
    stopped_at: datetime | None = None,
    tool_use_actual: int | None = None,
) -> sig.SpawnFacts:
    return sig.SpawnFacts(
        agent_id,
        session_id or f"session-{agent_id}",
        started_at,
        overage_rows,
        is_stopped,
        (),
        stopped_at,
        tool_use_actual,
    )


@unittest.skipIf(pgdw is None, "psycopg absent: _pg_learning_dualwrite unimportable")
class TestTriggeringSpawnSelection(unittest.TestCase):
    """(c) triggering = every member of each settled, joinable metric event the floor counts
    in the confirmation window — a task under budget_overage, a spawn otherwise."""

    def setUp(self) -> None:
        confirmation = _WINDOWS.start.confirmation
        self._budget = sig.get_tool_budget(os.environ)
        self._provenance_start: datetime | None = _WINDOWS.start.baseline
        self._spawns = [
            _get_spawn("confirmation-event", confirmation + timedelta(days=1)),
            _get_spawn(
                "confirmation-tool-use-overrun",
                confirmation + timedelta(days=2, hours=1),
                overage_rows=0,
                tool_use_actual=self._budget,
            ),
            _get_spawn(
                "confirmation-quiet", confirmation + timedelta(days=1), overage_rows=0
            ),
            _get_spawn("confirmation-late-event", confirmation + timedelta(days=4)),
            _get_spawn(
                "confirmation-synthesized", confirmation + timedelta(days=5), overage_rows=0
            )._replace(outcomes=({"attribution_source": "completion-synthesized"},)),
            # killed: the no-SubagentStop guardrail's leg, never an emit_failure trigger
            _get_spawn(
                "confirmation-stopless",
                confirmation + timedelta(days=5),
                overage_rows=0,
                is_stopped=False,
            ),
            _get_spawn("detection-event", _WINDOWS.start.detection + timedelta(days=1)),
            _get_spawn(None, confirmation + timedelta(days=2)),
            _get_spawn(
                "pending",
                _WINDOWS.end - timedelta(hours=1),
                overage_rows=0,
                is_stopped=False,
            ),
        ]
        self._fact_reads: list[list[str]] = []
        self._spawn_read_windows: list[timedelta] = []

        def _read_spawn_facts(
            agents: list[str],
            windows: object,
            *,
            evaluated_at: datetime | None = None,
            redelegation_window: timedelta = timedelta(0),
        ) -> tuple:
            self._spawn_read_windows.append(redelegation_window)
            return self._provenance_start, {_AGENT: list(self._spawns)}

        def _read_outcome_facts(agent_ids: list[str]) -> dict:
            self._fact_reads.append(agent_ids)
            return {agent_id: sig.OutcomeFacts(2, 61) for agent_id in agent_ids}

        for name, value in (
            ("_read_spawn_facts", _read_spawn_facts),
            ("_read_outcome_facts", _read_outcome_facts),
        ):
            patcher = mock.patch.object(pgdw, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_only_confirmation_window_metric_events_trigger(self) -> None:
        evidence = pgdw.read_pattern_evidence(_AGENT, _WINDOWS, _NOW)
        overage = evidence[sig.METRIC_BUDGET_OVERAGE].triggering
        self.assertEqual(
            [s.agent_id for s in overage],
            [
                "confirmation-late-event",
                "confirmation-tool-use-overrun",
                "confirmation-event",
            ],
        )
        self.assertEqual(
            (overage[0].verified_fail_rows, overage[0].tool_use_actual), (2, 61)
        )
        emit_failure = evidence[sig.METRIC_EMIT_FAILURE].triggering
        self.assertEqual([s.agent_id for s in emit_failure], ["confirmation-synthesized"])
        self.assertEqual(
            self._fact_reads,
            [
                [
                    "confirmation-event",
                    "confirmation-late-event",
                    "confirmation-synthesized",
                    "confirmation-tool-use-overrun",
                ]
            ],
        )

    def test_every_member_of_a_task_overrunning_on_combined_tool_use_triggers_once(
        self,
    ) -> None:
        window = timedelta(hours=1)
        first_at = _WINDOWS.start.confirmation + timedelta(days=1)
        first_stop = first_at + timedelta(minutes=20)
        self._spawns = [
            _get_spawn(
                "task-first", first_at, overage_rows=0, session_id="t",
                stopped_at=first_stop, tool_use_actual=self._budget - 15,
            ),
            _get_spawn(
                "task-continuation", first_stop + timedelta(minutes=5), overage_rows=0,
                session_id="t", stopped_at=first_stop + timedelta(minutes=30),
                tool_use_actual=15,
            ),
        ]
        evidence = pgdw.read_pattern_evidence(
            _AGENT, _WINDOWS, _NOW, redelegation_window=window
        )
        overage = evidence[sig.METRIC_BUDGET_OVERAGE]
        self.assertEqual(
            [s.agent_id for s in overage.triggering], ["task-continuation", "task-first"]
        )
        self.assertEqual(overage.floor.confirmation, sig.WindowCount(1, 1, 1))
        self.assertEqual(self._spawn_read_windows, [window])

    def test_triggering_count_equals_the_floor_confirmation_events(self) -> None:
        confirmation = _WINDOWS.start.confirmation
        provenance_starts = (
            ("provenance before the baseline", _WINDOWS.start.baseline),
            (
                "provenance inside the confirmation window",
                confirmation + timedelta(days=3),
            ),
            ("no provenance start", None),
        )
        for name, provenance_start in provenance_starts:
            self._provenance_start = provenance_start
            evidence = pgdw.read_pattern_evidence(_AGENT, _WINDOWS, _NOW)
            for metric_key in sorted(sig.METRIC_KEYS):
                with self.subTest(provenance=name, metric_key=metric_key):
                    self.assertEqual(
                        len(evidence[metric_key].triggering),
                        evidence[metric_key].floor.confirmation.events,
                    )

    def test_a_read_failure_returns_none(self) -> None:
        def _refuse(agent_ids: list[str]) -> dict:
            raise RuntimeError("relation core.outcomes does not exist")

        with mock.patch.object(pgdw, "_read_outcome_facts", _refuse):
            self.assertIsNone(pgdw.read_pattern_evidence(_AGENT, _WINDOWS, _NOW))


if __name__ == "__main__":
    unittest.main(verbosity=2)
