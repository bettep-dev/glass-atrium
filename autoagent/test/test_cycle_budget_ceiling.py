"""Cycle budget ceiling — the autoagent loop starts no agent past daemon-config.json cycle_max_budget_usd.

Protected invariants:
(1) no ceiling (cycle_max_budget_usd "") → every agent reaches the generation unit, as before;
(2) with a ceiling, each agent is reserved at worker cap + pre-verify cap before it starts,
    and an agent that would not fit is deferred (returned, not built), never failed;
(3) the reserve leaves the pre-verify cap out when pre-verify is skipped;
(4) the ledger charges each call at its per-call cap — the worst case, never an undercount;
(5) a malformed ceiling arrives as "0.00" (loader fails closed) → no agent starts;
(6) a ceiling below one agent's reserve says so by name, not as "budget reached";
(7) the worker and the pre-verify call each charge the ledger at their cap;
(8) a cycle never starts on a config that would drop or break the ceiling — an unusable
    file, a rejected ceiling, or a per-call cap that is not an amount exits
    DAEMON_CONFIG_INVALID with a FATAL line, with or without a ceiling set.

No database: seal_pg_reach covers every PG seam, build_patch_result is a stand-in that
charges the ledger the way the real worker + pre-verify calls do.

Run: python3 -m unittest autoagent.test.test_cycle_budget_ceiling -v
"""

from __future__ import annotations

import io
import sys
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

from _pg_seal import seal_pg_reach  # noqa: E402 — anchored by the sys.path loop above

_WORKER_CAP = "10.00"
_PRE_VERIFY_CAP = "5.00"
_AGENTS = ("dev-a", "dev-b", "dev-c", "dev-d")


def _pattern(agent: str):
    return dc.Pattern(
        date="2026-12-01",
        label=f"pattern of {agent}",
        frequency="3",
        agent=agent,
        status="identified",
        tier="user-pending",
        raw_line=f"pg:learning_log:1:pattern of {agent}|{agent}",
    )


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestCycleBudgetCeiling(unittest.TestCase):
    def setUp(self) -> None:
        self._reach = seal_pg_reach(self)
        self.built: list[str] = []
        for name, value in (
            ("WORKER_MAX_BUDGET_USD", _WORKER_CAP),
            ("PRE_VERIFY_MAX_BUDGET_USD", _PRE_VERIFY_CAP),
            ("build_patch_result", self._build),
            ("_drop_gated_patterns", lambda _agent, patterns, _gate: patterns),
            ("_drop_trial_held_agents", lambda groups: groups),
        ):
            patcher = mock.patch.object(dc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _build(self, agent, _patterns, **kwargs) -> str:
        # what the real unit spends: one worker call, then one pre-verify call unless skipped
        dc._CYCLE_LEDGER.charge(_WORKER_CAP)
        if not kwargs["skip_pre_verify"]:
            dc._CYCLE_LEDGER.charge(_PRE_VERIFY_CAP)
        self.built.append(agent)
        return f"row {agent}"

    def _loop(self, ceiling: str, *, skip_pre_verify: bool = False) -> list[str]:
        ledger = mock.patch.object(dc, "_CYCLE_LEDGER", dc.CycleSpendLedger(ceiling=dc._parse_cycle_ceiling(ceiling)))
        ledger.start()
        self.addCleanup(ledger.stop)
        report = SimpleNamespace(patches=[], cycle_date="2026-12-12")
        self.stderr = io.StringIO()
        with redirect_stderr(self.stderr):
            deferred = dc._run_generation_loop(
                report,
                [(agent, [_pattern(agent)]) for agent in _AGENTS],
                dc.GenerationRun(
                    regression_gate=object(),
                    agents_dir=Path("agents"),
                    skip_haiku=False,
                    skip_pre_verify=skip_pre_verify,
                    skip_loop_emit=False,
                ),
            )
        self.assertEqual(self._reach, [])
        return deferred

    def test_no_ceiling_builds_every_agent(self) -> None:
        self.assertEqual(self._loop(""), [])
        self.assertEqual(self.built, list(_AGENTS))
        self.assertEqual(self.stderr.getvalue(), "")

    def test_a_ceiling_defers_the_agents_that_would_not_fit(self) -> None:
        # 15.00 per agent → 40.00 fits two (30.00); the third would reach 45.00
        deferred = self._loop("40.00")
        self.assertEqual(self.built, ["dev-a", "dev-b"])
        self.assertEqual(deferred, ["dev-c", "dev-d"])
        self.assertEqual(dc._CYCLE_LEDGER.charged, Decimal("30.00"))
        self.assertEqual(dc._CYCLE_LEDGER.calls, 4)
        self.assertIn("cycle budget 40.00 USD reached", self.stderr.getvalue())
        self.assertIn("2 agent(s) deferred to the next cycle: dev-c, dev-d", self.stderr.getvalue())

    def test_a_ceiling_equal_to_the_reserve_still_lets_that_agent_start(self) -> None:
        self.assertEqual(self._loop("15.00"), ["dev-b", "dev-c", "dev-d"])
        self.assertEqual(self.built, ["dev-a"])

    def test_skipped_pre_verify_leaves_its_cap_out_of_the_reserve(self) -> None:
        self.assertEqual(self._loop("30.00", skip_pre_verify=True), ["dev-d"])
        self.assertEqual(self.built, ["dev-a", "dev-b", "dev-c"])

    def test_a_zero_ceiling_starts_no_agent(self) -> None:
        # the loader turns a malformed value into "0.00"
        self.assertEqual(self._loop("0.00"), list(_AGENTS))
        self.assertEqual(self.built, [])

    def test_a_ceiling_below_one_reserve_is_named_as_such(self) -> None:
        # 15.00 per agent (10.00 + 5.00) — a 12.00 ceiling can never start one
        self.assertEqual(self._loop("12.00"), list(_AGENTS))
        self.assertEqual(self.built, [])
        stderr = self.stderr.getvalue()
        self.assertIn("cycle budget 12.00 USD is below one agent's reserve of 15.00 USD", stderr)
        self.assertIn("worker cap 10.00 + pre-verify cap 5.00", stderr)
        self.assertNotIn("reached", stderr)

    def test_the_below_reserve_line_leaves_out_a_skipped_pre_verify(self) -> None:
        self.assertEqual(self._loop("9.00", skip_pre_verify=True), list(_AGENTS))
        self.assertIn("reserve of 10.00 USD (worker cap 10.00)", self.stderr.getvalue())


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestCycleSpendLedger(unittest.TestCase):
    def test_charge_counts_each_call_at_its_cap(self) -> None:
        ledger = dc.CycleSpendLedger(ceiling=Decimal("12.00"))
        ledger.charge("10.00")
        self.assertTrue(ledger.has_room_for(Decimal("2.00")))
        self.assertFalse(ledger.has_room_for(Decimal("2.01")))
        self.assertEqual((ledger.charged, ledger.calls), (Decimal("10.00"), 1))

    def test_no_ceiling_always_has_room(self) -> None:
        ledger = dc.CycleSpendLedger(ceiling=None)
        ledger.charge("10.00")
        self.assertTrue(ledger.has_room_for(Decimal("1000000.00")))

    def test_the_worker_call_charges_the_ledger(self) -> None:
        ledger = dc.CycleSpendLedger(ceiling=None)
        completed = SimpleNamespace(returncode=0, stdout="", stderr="")
        with (
            mock.patch.object(dc, "_CYCLE_LEDGER", ledger),
            mock.patch.object(dc, "WORKER_MAX_BUDGET_USD", _WORKER_CAP),
            mock.patch.object(dc, "_get_knob_errors", lambda _role: {}),
            mock.patch.object(dc.subprocess, "run", return_value=completed),
        ):
            dc._invoke_haiku_cli(prompt="p", claude_bin="claude", timeout_sec=5)
        self.assertEqual((ledger.charged, ledger.calls), (Decimal(_WORKER_CAP), 1))

    def test_the_pre_verify_call_charges_the_ledger(self) -> None:
        ledger = dc.CycleSpendLedger(ceiling=Decimal("40.00"))
        completed = SimpleNamespace(returncode=0, stdout="", stderr="")
        patch = dc.PatchProposal(
            target_file="agents/dev-a.md",
            rationale="r",
            proposed_diff="@@ -1 +1 @@\n-a\n+b\n",
            touched_frontmatter=False,
            estimated_added_lines=1,
            raw_response="",
            parse_mode="strict",
        )
        with (
            mock.patch.object(dc, "_CYCLE_LEDGER", ledger),
            mock.patch.object(dc, "PRE_VERIFY_MAX_BUDGET_USD", _PRE_VERIFY_CAP),
            mock.patch.object(dc, "_build_pre_verify_prompt", lambda _patch, _pattern: "p"),
            mock.patch.object(dc, "resolve_verifier_model", lambda: "verifier-model"),
            mock.patch.object(dc.subprocess, "run", return_value=completed) as run,
        ):
            dc.run_pre_verify(patch, _pattern("dev-a"), claude_bin="claude", timeout_sec=5)
        run.assert_called_once()
        self.assertEqual((ledger.charged, ledger.calls), (Decimal(_PRE_VERIFY_CAP), 1))


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR}")
class TestCycleBudgetConfigGate(unittest.TestCase):
    """_main exits DAEMON_CONFIG_INVALID before run_cycle on a config that drops or breaks the ceiling."""

    def setUp(self) -> None:
        self.pg_reach = seal_pg_reach(self)
        self.run_cycle = mock.MagicMock(side_effect=AssertionError("run_cycle reached past the gate"))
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

    def _run_main(self, argv: list[str], **config: str) -> tuple[int, list[str]]:
        stderr = io.StringIO()
        with (
            mock.patch.multiple(dc, **config) if config else nullcontext(),
            mock.patch.object(sys, "stdin", io.StringIO("")),
            redirect_stdout(io.StringIO()),
            redirect_stderr(stderr),
        ):
            rc = dc._main(argv)
        return rc, [line for line in stderr.getvalue().splitlines() if "FATAL" in line]

    def test_an_unusable_config_file_fails_the_cycle(self) -> None:
        reason = "JSONDecodeError: Expecting ',' delimiter: line 1 column 30 (char 29)"
        for argv in ([], ["--dry-run"]):
            with self.subTest(argv=argv):
                rc, fatal = self._run_main(argv, CONFIG_FILE_ERROR=reason)
                self.assertEqual(rc, dc.ExitCode.DAEMON_CONFIG_INVALID)
                self.assertEqual(len(fatal), 1, fatal)
                self.assertIn("daemon-config.json could not be used (JSONDecodeError", fatal[0])
                self.assertIn("cycle_max_budget_usd included", fatal[0])
        self.run_cycle.assert_not_called()

    def test_a_rejected_ceiling_fails_the_cycle(self) -> None:
        reason = '"40" is not a valid cycle budget (allowed: a 2-decimal string such as "40.00")'
        rc, fatal = self._run_main(
            [], CYCLE_BUDGET_ERROR=reason, CYCLE_MAX_BUDGET_USD="0.00"
        )
        self.assertEqual(rc, dc.ExitCode.DAEMON_CONFIG_INVALID)
        self.assertEqual(len(fatal), 1, fatal)
        self.assertIn('daemon-config.json cycle_max_budget_usd="40" is not a valid', fatal[0])
        self.run_cycle.assert_not_called()

    def test_a_per_call_cap_that_is_not_an_amount_fails_the_cycle_without_a_ceiling(self) -> None:
        for key, value in (
            ("WORKER_MAX_BUDGET_USD", "ten"),
            ("WORKER_MAX_BUDGET_USD", "NaN"),
            ("PRE_VERIFY_MAX_BUDGET_USD", "-1.00"),
        ):
            with self.subTest(key=key, value=value):
                rc, fatal = self._run_main([], **{key: value})
                self.assertEqual(rc, dc.ExitCode.DAEMON_CONFIG_INVALID)
                self.assertEqual(len(fatal), 1, fatal)
                self.assertIn(f"{key.lower()}={value!r} is not a USD amount", fatal[0])
        self.run_cycle.assert_not_called()

    def test_a_clean_config_reaches_the_cycle(self) -> None:
        self.run_cycle.side_effect = RuntimeError("reached")
        with self.assertRaises(RuntimeError):
            self._run_main(["--dry-run"])
        self.run_cycle.assert_called_once()


if __name__ == "__main__":
    unittest.main()
