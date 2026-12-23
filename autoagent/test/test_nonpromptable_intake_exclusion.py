"""Contract tests for intake eligibility by metric key.

``read_user_pending_patterns`` in ``autoagent/daemon_cycle.py`` admits only
intake rows that carry a primary metric key. A keyless row is skipped before
the intake re-check and generation, and every skip writes one
``eval_result='no-metric-key'`` loop event. A keyless row of a discovery
family (a self-reported family the aggregator never keys) is ineligible by
design: it gets no stderr line of its own, and one INFO line counts all of
them. Any other keyless row — a keyed family's row without its key, or a
family intake does not know — keeps its own WARN. A keyed row is admitted
whatever its label, the budget-overage family included.

Protected invariants:
(1) every keyless row is skipped and produces exactly one named row;
(2) every keyed row is admitted with its label and key unchanged;
(3) the skip path emits no write beyond the loop event, so terminal
    ``core.learning_log`` rows keep their status and last_transition_reason;
(4) a keyless row never reaches the generation loop, which holds the re-check;
(5) by design is decided by the row's family, never by a list of rows: a
    keyless row outside the discovery families is never folded into the count;
(6) the discovery families intake knows are the aggregator's keyless families.

Stub reader + recorded loop events — no PG is touched; the cycle row runs
under ``seal_pg_reach``. Run with either runner:
    uv run --with pytest pytest autoagent/test/test_nonpromptable_intake_exclusion.py -v
    python3 -m unittest autoagent.test.test_nonpromptable_intake_exclusion -v
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HOOKS_DIR = _REPO_ROOT / "hooks"
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_TEST_DIR = Path(__file__).resolve().parent

for _anchor in (_HOOKS_DIR, _AUTOAGENT_DIR, _TEST_DIR):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

try:
    import daemon_cycle as dc
    from daemon_cycle_parts import loop_events, park_reasons, pattern_labels

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — psycopg absent → skip, not error
    dc = None  # type: ignore[assignment]
    loop_events = None  # type: ignore[assignment]
    park_reasons = None  # type: ignore[assignment]
    pattern_labels = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

from _pg_seal import get_seam_owner, seal_pg_reach

_AGENT = "glass-atrium-dev-python"
_OTHER_AGENT = "glass-atrium-dev-node"
_BUDGET_LABEL = "budget-overage concentration"
_SKIP_EVAL = "no-metric-key"
_OWN_LINE = f"WARN: pattern {_SKIP_EVAL}"
_COUNT_LINE = f"INFO: pattern {_SKIP_EVAL}"
# signature cores as core.learning_log stores them: the numerics already stripped
_PATTERN5_CORE = "agent instruction-improvement candidate (failure rate)"
_PATTERN5_OLD_CORE = "agent instruction-improvement candidate (failure rate )"
_DISCOVERY_CORES = (
    ("pattern-1 fail label", "repeated failure by same agent"),
    ("pattern-1 legacy Korean label", "동일 에이전트 반복 실패"),
    ("pattern-2 rework label", "high rework-request frequency (feature)"),
    ("pattern-3 metric_pass label", "metric_pass auto-judgment needs improvement"),
    ("pattern-5 rate label", _PATTERN5_CORE),
    ("pattern-5 rate label, old form", _PATTERN5_OLD_CORE),
    ("pattern-5 legacy Korean label", "에이전트 지침 개선 후보 (실패율 )"),
    ("pattern-6 task-type label", "bug-fix type low success rate"),
    ("size-est label", "size-est under-estimate concentration (avg overrun + tool_uses)"),
)
_OTHER_KEYLESS_CORES = (
    ("budget-overage family without its key", _BUDGET_LABEL),
    ("emit-failure family without its key", "emit-failure concentration"),
    ("pattern-1 display label, never a stored core", "recurring negative-signal concentration"),
    ("a family intake does not know", "probe family nobody registered"),
)


def _load_aggregator():
    """learning-aggregator.py under its dashed name; main() is guarded, so nothing runs."""
    spec = importlib.util.spec_from_file_location(
        "learning_aggregator_intake_probe", _HOOKS_DIR / "learning-aggregator.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stderr(io.StringIO()):
        spec.loader.exec_module(module)
    return module


def _intake_row(
    label: str,
    row_id: int = 910001,
    agent: str = _AGENT,
    metric_key: str | None = None,
) -> dict:
    """One reader-shaped intake row (read_pending_learning_patterns contract)."""
    return {
        "id": row_id,
        "agent": agent,
        "pattern_signature": f"{label}|{agent}",
        "frequency": 4,
        "status": "identified",
        "discovered_date": date(2026, 8, 1),
        "metric_key": metric_key,
    }


def _get_skips(events: list[dict]) -> list[dict]:
    return [
        env["args"]
        for env in events
        if env.get("op") == "write_autoagent_loop_event"
        and env.get("args", {}).get("eval_result") == _SKIP_EVAL
    ]


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestMetricKeyIntakeEligibility(unittest.TestCase):
    def _intake(self, rows: list[dict]) -> tuple[list, list, str]:
        events: list[dict] = []
        pg_reach = seal_pg_reach(self)
        with tempfile.TemporaryDirectory() as d:
            agents_dir = Path(d)
            for agent in (_AGENT, _OTHER_AGENT):
                (agents_dir / f"{agent}.md").write_text("probe", encoding="utf-8")
            patchers = (
                mock.patch.object(dc.pg_access, "HAS_PG_PATTERN_READ", True),
                mock.patch.object(
                    dc.pg_access, "_pg_read_pending_patterns", lambda: rows, create=True
                ),
                mock.patch.object(
                    dc.loop_emit,
                    "_invoke_pg_helper",
                    lambda envelope: events.append(envelope) or True,
                ),
            )
            for patcher in patchers:
                patcher.start()
                self.addCleanup(patcher.stop)
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                patterns = dc.read_user_pending_patterns(
                    agents_dir / "unused-log.md", 10, agents_dir=agents_dir, live=False
                )
        self.assertEqual(pg_reach, [])
        return patterns, events, stderr.getvalue()

    def _assert_one_skip_row(self, events: list[dict]) -> None:
        skips = _get_skips(events)
        self.assertEqual(len(skips), 1, f"expected one named row, got {events}")
        self.assertEqual(skips[0]["agent"], _AGENT)
        self.assertEqual(skips[0]["changes_added"], 0)
        self.assertEqual(skips[0]["changes_removed"], 0)

    def test_a_keyless_discovery_row_is_skipped_with_its_loop_event_and_no_line_of_its_own(
        self,
    ) -> None:
        for name, core in _DISCOVERY_CORES:
            with self.subTest(name):
                patterns, events, stderr_text = self._intake([_intake_row(core)])
                self.assertEqual(patterns, [], f"{name} passed intake")
                self.assertNotIn("WARN", stderr_text)
                self.assertIn(f"{_COUNT_LINE} — 1 row(s) of 1 agent(s), by design", stderr_text)
                self.assertIn(park_reasons.NO_METRIC_KEY_REASON, stderr_text)
                self._assert_one_skip_row(events)

    def test_a_keyless_row_outside_the_discovery_families_keeps_its_own_warning(
        self,
    ) -> None:
        for name, core in _OTHER_KEYLESS_CORES:
            with self.subTest(name):
                patterns, events, stderr_text = self._intake([_intake_row(core)])
                self.assertEqual(patterns, [], f"{name} passed intake")
                self.assertIn(f"{_OWN_LINE} — agent={_AGENT}", stderr_text)
                self.assertIn(repr(f"{core}|{_AGENT}"), stderr_text)
                self.assertIn(park_reasons.NO_METRIC_KEY_UNEXPECTED_REASON, stderr_text)
                self.assertNotIn(_COUNT_LINE, stderr_text)
                self._assert_one_skip_row(events)

    def test_the_discovery_skips_of_one_intake_print_one_count_line(self) -> None:
        rows = [
            # the two stored forms of one family for one agent, a space apart
            _intake_row(_PATTERN5_CORE, row_id=920001),
            _intake_row(_PATTERN5_OLD_CORE, row_id=920002),
            _intake_row(dc.PATTERN1_FAIL_LABEL_EN, row_id=920003, agent=_OTHER_AGENT),
            _intake_row(_BUDGET_LABEL, row_id=920004, agent=_OTHER_AGENT),
            _intake_row(_BUDGET_LABEL, row_id=920005, metric_key="budget_overage"),
        ]

        patterns, events, stderr_text = self._intake(rows)

        self.assertEqual([p.row_id for p in patterns], [920005])
        lines = stderr_text.splitlines()
        self.assertEqual(
            [line for line in lines if _COUNT_LINE in line],
            [
                f"[daemon-cycle] {_COUNT_LINE} — 3 row(s) of 2 agent(s), by design: "
                f"{park_reasons.NO_METRIC_KEY_REASON}; the loop events name the agents"
            ],
        )
        own_lines = [line for line in lines if _OWN_LINE in line]
        self.assertEqual(len(own_lines), 1, own_lines)
        self.assertIn(f"agent={_OTHER_AGENT}", own_lines[0])
        self.assertIn(_BUDGET_LABEL, own_lines[0])
        self.assertEqual(
            sorted(skip["agent"] for skip in _get_skips(events)),
            sorted([_AGENT, _AGENT, _OTHER_AGENT, _OTHER_AGENT]),
        )

    def test_a_keyed_budget_overage_row_passes_intake_with_its_key(self) -> None:
        patterns, events, stderr_text = self._intake(
            [_intake_row(_BUDGET_LABEL, metric_key="budget_overage")]
        )
        self.assertEqual(
            [(p.label, p.agent, p.metric_key) for p in patterns],
            [(_BUDGET_LABEL, _AGENT, "budget_overage")],
        )
        self.assertNotIn(_SKIP_EVAL, stderr_text)
        self.assertEqual(events, [])

    def test_the_discovery_families_are_the_aggregators_keyless_families(self) -> None:
        aggregator = _load_aggregator()
        self.assertEqual(
            pattern_labels._DISCOVERY_FAMILY_PREFIXES, aggregator._KEYLESS_FAMILY_PREFIXES
        )
        self.assertEqual(pattern_labels._DISCOVERY_FAMILY_SUFFIX, aggregator._PATTERN6_SUFFIX)
        cores = [core for _name, core in (*_DISCOVERY_CORES, *_OTHER_KEYLESS_CORES)]
        cores += sorted(aggregator._KEYED_LABELS)
        for core in cores:
            with self.subTest(core):
                self.assertEqual(
                    pattern_labels.is_discovery_family_label(core),
                    aggregator._is_keyless_family(core),
                )

    def test_a_mixed_batch_drops_only_the_keyless_rows(self) -> None:
        rows = [
            _intake_row(_BUDGET_LABEL, row_id=930001, metric_key="budget_overage"),
            _intake_row(dc.PATTERN1_SOFT_LABEL_EN, row_id=930002),
            _intake_row(
                "emit-failure concentration", row_id=930003, metric_key="emit_failure"
            ),
            _intake_row(dc.PATTERN1_FAIL_LABEL_KO, row_id=930004),
        ]
        patterns, events, _ = self._intake(rows)
        self.assertEqual(sorted(p.row_id for p in patterns), [930001, 930003])
        self.assertEqual(len(_get_skips(events)), 2)

    def test_a_keyless_row_off_the_roster_reports_roster_mismatch_not_the_key_skip(
        self,
    ) -> None:
        patterns, events, stderr_text = self._intake(
            [_intake_row("agent instruction-improvement candidate", agent="bug-fix")]
        )
        self.assertEqual(patterns, [])
        self.assertIn("WARN: intake roster mismatch", stderr_text)
        self.assertEqual(
            [env["args"]["eval_result"] for env in events], ["roster-mismatch"]
        )

    # The skip path writes nothing but the loop event, so terminal
    # core.learning_log rows keep their status and last_transition_reason.
    def test_a_skipped_row_writes_only_its_loop_event(self) -> None:
        _, events, _ = self._intake([_intake_row(_BUDGET_LABEL)])
        self.assertEqual(
            {env.get("op") for env in events}, {"write_autoagent_loop_event"}
        )

    # eval_result is varchar(32) — the skip token must fit its column.
    def test_the_skip_token_fits_the_eval_result_column(self) -> None:
        _, events, _ = self._intake([_intake_row(_BUDGET_LABEL)])
        self.assertLessEqual(
            len(events[0]["args"]["eval_result"]), loop_events.EVAL_RESULT_MAX_LEN
        )

    # The cap machinery this skip sits beside is untouched.
    def test_the_repeat_apply_cap_constants_are_unchanged(self) -> None:
        self.assertEqual(dc.APPLY_CAP_THRESHOLD, 3)
        self.assertIn("repeat-apply cap:", dc.APPLY_CAP_REASON_TEMPLATE)


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestKeylessRowNeverReachesGeneration(unittest.TestCase):
    """run_cycle hands the generation loop — home of the re-check — keyed rows only."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "logs").mkdir()
        agents_dir = self.root / "agents"
        agents_dir.mkdir()
        (agents_dir / f"{_AGENT}.md").write_text("probe", encoding="utf-8")
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.pg_reach = seal_pg_reach(self)

    def test_only_the_keyed_row_reaches_the_generation_loop(self) -> None:
        rows = [
            _intake_row(_BUDGET_LABEL, row_id=940001, metric_key="budget_overage"),
            _intake_row(dc.PATTERN1_SOFT_LABEL_EN, row_id=940002),
        ]
        handed: list[int] = []

        # every pattern the check judges passes: only its keyed filter decides
        def _pass_power(pattern, _inputs, _windows):
            power_pass = dc.PowerPass(pattern, None, 1.0, 1.0, [], None, None)
            return dc.POWER.VERDICT.PASSING, "probe pass", power_pass

        def run_generation(_report, agent_groups, *_args, **_kwargs) -> list[str]:
            handed.extend(p.row_id for _, group in agent_groups for p in group)
            return []  # no agent deferred by the cycle budget

        # After the seal: each replaces one seam the seal already covers.
        for name, value in (
            ("HAS_PG_PATTERN_READ", True),
            ("_pg_read_pending_patterns", lambda: list(rows)),
            ("_pg_read_spawn_facts", lambda _agents, _windows: (None, {})),
            ("_invoke_pg_helper", lambda _envelope: True),
            ("_read_power_inputs", lambda _agents, _windows: None),
            ("_get_pattern_power_verdict", _pass_power),
            ("_run_generation_loop", run_generation),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

        with contextlib.redirect_stderr(io.StringIO()):
            dc.run_cycle(
                log_path=self.root / "learning-log.md",
                agents_dir=self.root / "agents",
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=True,
            )

        self.assertEqual(self.pg_reach, [])
        self.assertEqual(handed, [940001])


if __name__ == "__main__":
    unittest.main()
