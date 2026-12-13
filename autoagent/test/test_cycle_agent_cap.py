"""Cycle agent cap — the autoagent loop starts a generator call for at most N agents a cycle.

Protected invariants:
(1) no --limit and no AUTOAGENT_AGENT_LIMIT → daemon-config.json cycle_max_agents decides,
    and its "0" means no cap; an explicit limit wins, and an explicit 0 means no cap;
(2) the cap is counted after the loop's gates: an agent a gate drops takes no slot;
(3) a slot is taken by an agent that reached a generator call — the timeout back-off row
    calls nothing and takes none — while a no-call run counts every agent it built;
(4) an agent past the cap is left for the next cycle, named on the ledger and in one
    INFO line, never failed and never mixed into the budget's deferred list;
(5) the budget ceiling and the agent cap each stop the cycle on their own terms;
(6) a whole cycle reports the cap in force, the agents started and the agents left;
(7) a rejected cycle_max_agents exits DAEMON_CONFIG_INVALID with a FATAL line, and _main
    hands run_cycle None unless a limit was given.

No database: seal_pg_reach covers every PG seam. The loop class uses a build_patch_result
stand-in; the whole-cycle class runs the real unit with the generator call skipped.

Run: python3 -m unittest autoagent.test.test_cycle_agent_cap -v
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
for _path in (_REPO_ROOT / "hooks", _REPO_ROOT / "autoagent", Path(__file__).resolve().parent):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — any import failure → skip, named in the reason
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

import _outcome_signal as sig  # noqa: E402 — anchored by the sys.path loop above
from _pg_seal import seal_pg_reach  # noqa: E402 — anchored by the sys.path loop above

_WORKER_CAP = "10.00"
_PRE_VERIFY_CAP = "5.00"
_AGENTS = ("dev-a", "dev-b", "dev-c", "dev-d")
_CYCLE_AGENTS = tuple(f"dev-{index}" for index in range(1, 8))


def _pattern(agent: str, row_id: int = 1):
    return dc.Pattern(
        date="2026-12-01",
        label=f"pattern of {agent}",
        frequency="3",
        agent=agent,
        status="identified",
        tier="user-pending",
        raw_line=f"pg:learning_log:{row_id}:pattern of {agent}|{agent}",
        row_id=row_id,
        metric_key=sig.METRIC_BUDGET_OVERAGE,
    )


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestResolveAgentLimit(unittest.TestCase):
    def _resolve(self, limit: int | None, configured: str) -> int:
        with mock.patch.object(dc, "CYCLE_MAX_AGENTS", configured):
            return dc._resolve_agent_limit(limit)

    def test_no_limit_given_takes_the_configured_cap(self) -> None:
        self.assertEqual(self._resolve(None, "5"), 5)
        self.assertEqual(self._resolve(None, "12"), 12)

    def test_a_configured_zero_is_no_cap(self) -> None:
        self.assertEqual(self._resolve(None, "0"), dc.UNLIMITED_AGENTS)

    def test_an_explicit_limit_wins_over_the_configured_cap(self) -> None:
        self.assertEqual(self._resolve(7, "5"), 7)
        self.assertEqual(self._resolve(2, "0"), 2)

    def test_an_explicit_zero_or_negative_is_no_cap(self) -> None:
        for limit in (0, -1):
            with self.subTest(limit=limit):
                self.assertEqual(self._resolve(limit, "5"), dc.UNLIMITED_AGENTS)

    def test_the_shipped_default_is_a_cap(self) -> None:
        # no daemon-config.json in the test environment → the loader's own default
        import daemon_config

        self.assertEqual(daemon_config._FALLBACK["cycle_max_agents"], "5")
        self.assertEqual(self._resolve(None, daemon_config._FALLBACK["cycle_max_agents"]), 5)


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestAgentCapLoop(unittest.TestCase):
    def setUp(self) -> None:
        self._reach = seal_pg_reach(self)
        self.built: list[str] = []
        self.gated: set[str] = set()
        self.no_call: set[str] = set()
        for name, value in (
            ("WORKER_MAX_BUDGET_USD", _WORKER_CAP),
            ("PRE_VERIFY_MAX_BUDGET_USD", _PRE_VERIFY_CAP),
            ("build_patch_result", self._build),
            ("_drop_gated_patterns", self._drop_gated),
            ("_drop_trial_held_agents", lambda groups: groups),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _drop_gated(self, agent, patterns, _gate):
        return [] if agent in self.gated else patterns

    def _build(self, agent, _patterns, **kwargs) -> str:
        self.built.append(agent)
        # what the real unit spends, unless it is a back-off row or the call is skipped
        if agent not in self.no_call and not kwargs["skip_haiku"]:
            dc._CYCLE_LEDGER.charge(_WORKER_CAP)
            if not kwargs["skip_pre_verify"]:
                dc._CYCLE_LEDGER.charge(_PRE_VERIFY_CAP)
        return f"row {agent}"

    def _loop(self, max_agents: int, *, ceiling: str = "", no_call_run: bool = False) -> list[str]:
        self.ledger = dc.CycleSpendLedger(
            ceiling=dc._parse_cycle_ceiling(ceiling), max_agents=max_agents
        )
        ledger = mock.patch.object(dc, "_CYCLE_LEDGER", self.ledger)
        ledger.start()
        self.addCleanup(ledger.stop)
        self.report = SimpleNamespace(patches=[], cycle_date="2026-12-12")
        self.stderr = io.StringIO()
        with redirect_stderr(self.stderr):
            deferred = dc._run_generation_loop(
                self.report,
                [(agent, [_pattern(agent)]) for agent in _AGENTS],
                dc.GenerationRun(
                    regression_gate=object(),
                    agents_dir=Path("agents"),
                    skip_haiku=no_call_run,
                    skip_pre_verify=no_call_run,
                    skip_loop_emit=no_call_run,
                ),
            )
        self.assertEqual(self._reach, [])
        return deferred

    def test_no_cap_builds_every_agent(self) -> None:
        self.assertEqual(self._loop(dc.UNLIMITED_AGENTS), [])
        self.assertEqual(self.built, list(_AGENTS))
        self.assertEqual((self.ledger.agents_started, self.ledger.agents_held), (4, []))
        self.assertEqual(self.stderr.getvalue(), "")

    def test_the_cap_leaves_the_agents_past_it_for_the_next_cycle(self) -> None:
        deferred = self._loop(2)
        self.assertEqual(self.built, ["dev-a", "dev-b"])
        self.assertEqual(self.report.patches, ["row dev-a", "row dev-b"])
        self.assertEqual(self.ledger.agents_started, 2)
        self.assertEqual(self.ledger.agents_held, ["dev-c", "dev-d"])
        # the budget's own list stays the budget's
        self.assertEqual(deferred, [])

    def test_the_cap_is_named_once_on_stderr(self) -> None:
        self._loop(2)
        lines = self.stderr.getvalue().splitlines()
        self.assertEqual(len(lines), 1, lines)
        self.assertIn("INFO: agent cap 2 reached", lines[0])
        self.assertIn("2 agent(s) left for the next cycle: dev-c, dev-d", lines[0])
        self.assertIn("cycle_max_agents", lines[0])
        self.assertNotIn("WARN", lines[0])

    def test_a_cap_equal_to_the_agents_holds_none(self) -> None:
        self._loop(len(_AGENTS))
        self.assertEqual(self.built, list(_AGENTS))
        self.assertEqual(self.ledger.agents_held, [])
        self.assertEqual(self.stderr.getvalue(), "")

    def test_a_gated_agent_takes_no_slot(self) -> None:
        self.gated = {"dev-a", "dev-b"}
        self._loop(2)
        self.assertEqual(self.built, ["dev-c", "dev-d"])
        self.assertEqual((self.ledger.agents_started, self.ledger.agents_held), (2, []))

    def test_a_row_that_made_no_call_takes_no_slot(self) -> None:
        self.no_call = {"dev-a"}
        self._loop(2)
        self.assertEqual(self.built, ["dev-a", "dev-b", "dev-c"])
        self.assertEqual(self.ledger.agents_started, 2)
        self.assertEqual(self.ledger.agents_held, ["dev-d"])

    def test_a_no_call_run_counts_every_agent_it_builds(self) -> None:
        self._loop(3, no_call_run=True)
        self.assertEqual(self.built, ["dev-a", "dev-b", "dev-c"])
        self.assertEqual(self.ledger.agents_started, 3)
        self.assertEqual(self.ledger.agents_held, ["dev-d"])
        self.assertEqual(self.ledger.charged, Decimal("0.00"))

    def test_the_budget_stops_the_cycle_when_it_runs_out_first(self) -> None:
        # 15.00 per agent → 30.00 fits two; the cap of three is never reached
        deferred = self._loop(3, ceiling="30.00")
        self.assertEqual(self.built, ["dev-a", "dev-b"])
        self.assertEqual(deferred, ["dev-c", "dev-d"])
        self.assertEqual(self.ledger.agents_held, [])
        self.assertNotIn("agent cap", self.stderr.getvalue())

    def test_the_cap_stops_the_cycle_when_it_is_reached_first(self) -> None:
        deferred = self._loop(1, ceiling="30.00")
        self.assertEqual(self.built, ["dev-a"])
        self.assertEqual(deferred, [])
        self.assertEqual(self.ledger.agents_held, ["dev-b", "dev-c", "dev-d"])
        self.assertNotIn("cycle budget", self.stderr.getvalue())


def _pass_keyed_power(patterns: list, *, skip_loop_emit: bool) -> object:
    """Every keyed pattern passes the power check, the generation path's entry."""
    passes = [dc.PowerPass(pattern, None, 1.0, 1.0, [], None, None) for pattern in patterns]
    return dc.PowerResult(dc._get_power_counts(), passes, None)


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestCycleReportsTheCap(unittest.TestCase):
    """A whole no-write cycle over seven passing agents, the generator call skipped."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self._root = Path(tmp.name)
        self._agents_dir = self._root / "agents"
        self._agents_dir.mkdir()
        for agent in _CYCLE_AGENTS:
            (self._agents_dir / f"{agent}.md").write_text(
                f"---\nname: {agent}\n---\n# Body\nWork rule line.\n", encoding="utf-8"
            )
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self._root)})
        env.start()
        self.addCleanup(env.stop)
        self._reach = seal_pg_reach(self)
        patterns = [_pattern(agent, index) for index, agent in enumerate(_CYCLE_AGENTS, start=1)]
        for name, value in (
            ("read_user_pending_patterns", lambda *a, **k: list(patterns)),
            ("check_pattern_power", _pass_keyed_power),
            ("CYCLE_MAX_BUDGET_USD", ""),
            ("CYCLE_BUDGET_ERROR", ""),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _cycle(self, configured: str, **limit: int | None):
        self.stderr = io.StringIO()
        with mock.patch.object(dc, "CYCLE_MAX_AGENTS", configured), redirect_stderr(self.stderr):
            report = dc.run_cycle(
                log_path=self._root / "learning-log.md",
                agents_dir=self._agents_dir,
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=True,
                **limit,
            )
        self.assertEqual(self._reach, [])
        return report

    def _summary(self, report) -> tuple[int, int, int, int]:
        guard = report.cost_guard
        return (
            len(report.patches),
            guard["agent_cap"],
            guard["cycle_agents_started"],
            guard["agent_cap_deferred_agents"],
        )

    def test_the_default_cap_starts_five_and_leaves_two(self) -> None:
        report = self._cycle("5", limit=None)
        self.assertEqual(self._summary(report), (5, 5, 5, 2))
        self.assertEqual(
            [patch.pattern_agent for patch in report.patches], list(_CYCLE_AGENTS[:5])
        )
        self.assertEqual(report.cost_guard["max_haiku_calls"], 5)
        self.assertEqual(report.cost_guard["cycle_deferred_agents"], 0)
        self.assertIn("agent cap 5 reached", self.stderr.getvalue())
        self.assertIn("dev-6, dev-7", self.stderr.getvalue())

    def test_a_configured_zero_starts_every_agent(self) -> None:
        report = self._cycle("0", limit=None)
        self.assertEqual(self._summary(report), (7, dc.UNLIMITED_AGENTS, 7, 0))
        self.assertNotIn("agent cap", self.stderr.getvalue())

    def test_a_configured_cap_is_used(self) -> None:
        self.assertEqual(self._summary(self._cycle("3", limit=None)), (3, 3, 3, 4))

    def test_an_explicit_zero_limit_starts_every_agent(self) -> None:
        report = self._cycle("5", limit=0)
        self.assertEqual(self._summary(report), (7, dc.UNLIMITED_AGENTS, 7, 0))

    def test_an_explicit_limit_wins_over_the_configured_cap(self) -> None:
        self.assertEqual(self._summary(self._cycle("5", limit=6)), (6, 6, 6, 1))
        self.assertEqual(self._summary(self._cycle("0", limit=2)), (2, 2, 2, 5))


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestAgentCapConfigGate(unittest.TestCase):
    """_main: a rejected cycle_max_agents never reaches run_cycle; a limit reaches it as given."""

    def setUp(self) -> None:
        self.pg_reach = seal_pg_reach(self)
        self.run_cycle = mock.MagicMock(side_effect=RuntimeError("reached"))
        for name, value in (
            ("HAS_PAUSE_LIB", False),
            ("run_cycle", self.run_cycle),
            ("KNOB_ERRORS", {}),
            ("VALUE_ERRORS", {}),
            ("CONFIG_FILE_ERROR", ""),
            ("CYCLE_BUDGET_ERROR", ""),
            ("CYCLE_AGENTS_ERROR", ""),
            ("CYCLE_MAX_BUDGET_USD", ""),
            ("WORKER_MAX_BUDGET_USD", _WORKER_CAP),
            ("PRE_VERIFY_MAX_BUDGET_USD", _PRE_VERIFY_CAP),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self) -> None:
        self.assertEqual(self.pg_reach, [])

    def _run_main(self, argv: list[str], **config: object) -> tuple[int, list[str]]:
        stderr = io.StringIO()
        with (
            mock.patch.multiple(dc, **config) if config else nullcontext(),
            mock.patch.object(sys, "stdin", io.StringIO("")),
            redirect_stdout(io.StringIO()),
            redirect_stderr(stderr),
        ):
            rc = dc._main(argv)
        return rc, [line for line in stderr.getvalue().splitlines() if "FATAL" in line]

    def _limit_reaching_run_cycle(self, argv: list[str], **config: object) -> object:
        self.run_cycle.reset_mock()
        with self.assertRaises(RuntimeError):
            self._run_main(argv, **config)
        return self.run_cycle.call_args.kwargs["limit"]

    def test_a_rejected_agent_cap_fails_the_cycle(self) -> None:
        reason = '"five" is not a valid agent cap (allowed: a whole number from 1 to 999, or 0 for no cap)'
        for argv in ([], ["--dry-run"], ["--limit", "3"]):
            with self.subTest(argv=argv):
                rc, fatal = self._run_main(argv, CYCLE_AGENTS_ERROR=reason)
                self.assertEqual(rc, dc.ExitCode.DAEMON_CONFIG_INVALID)
                self.assertEqual(len(fatal), 1, fatal)
                self.assertIn(
                    'daemon-config.json cycle_max_agents="five" is not a valid agent cap', fatal[0]
                )
        self.run_cycle.assert_not_called()

    def test_no_limit_given_hands_run_cycle_none(self) -> None:
        self.assertIsNone(
            self._limit_reaching_run_cycle(["--dry-run"], DEFAULT_PATTERN_LIMIT=None)
        )

    def test_a_limit_flag_reaches_run_cycle_as_given(self) -> None:
        for given, expected in (("3", 3), ("0", 0)):
            with self.subTest(given=given):
                limit = self._limit_reaching_run_cycle(
                    ["--dry-run", "--limit", given], DEFAULT_PATTERN_LIMIT=None
                )
                self.assertEqual(limit, expected)

    def test_the_env_limit_is_the_default_of_the_flag(self) -> None:
        # DEFAULT_PATTERN_LIMIT is what AUTOAGENT_AGENT_LIMIT resolved to at import
        self.assertEqual(
            self._limit_reaching_run_cycle(["--dry-run"], DEFAULT_PATTERN_LIMIT=0), 0
        )
        self.assertEqual(
            self._limit_reaching_run_cycle(
                ["--dry-run", "--limit", "4"], DEFAULT_PATTERN_LIMIT=9
            ),
            4,
        )


if __name__ == "__main__":
    unittest.main()
