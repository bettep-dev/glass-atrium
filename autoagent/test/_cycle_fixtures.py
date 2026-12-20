"""What the generation-loop suites share: the two per-call caps, the agents of a loop, one pattern
per agent, and the patches that stand the loop's collaborators in.

Shared by test_cycle_agent_cap.py and test_cycle_budget_ceiling.py, which each kept a copy.
``dc`` is passed in: both suites import daemon_cycle under a guard that skips on an import failure.
"""

from __future__ import annotations

import unittest
from collections.abc import Callable
from typing import Any
from unittest import mock

WORKER_CAP = "10.00"
PRE_VERIFY_CAP = "5.00"
AGENTS = ("dev-a", "dev-b", "dev-c", "dev-d")


def make_pattern(dc: Any, agent: str, log_row: int = 1, **fields: Any) -> Any:
    """One identified, user-pending pattern of ``agent`` read from learning-log row ``log_row``;
    ``fields`` are passed to ``dc.Pattern`` as they are."""
    return dc.Pattern(
        date="2026-12-01",
        label=f"pattern of {agent}",
        frequency="3",
        agent=agent,
        status="identified",
        tier="user-pending",
        raw_line=f"pg:learning_log:{log_row}:pattern of {agent}|{agent}",
        **fields,
    )


def patch_loop_units(
    testcase: unittest.TestCase,
    dc: Any,
    *,
    build: Callable[..., str],
    drop_gated: Callable[..., list],
) -> None:
    """Patch the caps and the loop's collaborators on ``dc`` for one test: ``build`` stands in for
    the unit that builds a patch, ``drop_gated`` for the gate filter; no agent is held by a trial."""
    for name, value in (
        ("WORKER_MAX_BUDGET_USD", WORKER_CAP),
        ("PRE_VERIFY_MAX_BUDGET_USD", PRE_VERIFY_CAP),
        ("build_patch_result", build),
        ("_drop_gated_patterns", drop_gated),
        ("_drop_trial_held_agents", lambda groups: groups),
    ):
        patcher = mock.patch.object(dc, name, value)
        patcher.start()
        testcase.addCleanup(patcher.stop)


def patch_config_gate(testcase: unittest.TestCase, dc: Any, run_cycle: mock.MagicMock) -> None:
    """Patch ``dc`` to a daemon config with no error and no cycle ceiling, and ``run_cycle`` in
    place of the cycle, for one test of the gate ``_main`` runs before it."""
    for name, value in (
        ("HAS_PAUSE_LIB", False),
        ("run_cycle", run_cycle),
        ("KNOB_ERRORS", {}),
        ("VALUE_ERRORS", {}),
        ("CONFIG_FILE_ERROR", ""),
        ("CYCLE_BUDGET_ERROR", ""),
        ("CYCLE_AGENTS_ERROR", ""),
        ("CYCLE_MAX_BUDGET_USD", ""),
        ("WORKER_MAX_BUDGET_USD", WORKER_CAP),
        ("PRE_VERIFY_MAX_BUDGET_USD", PRE_VERIFY_CAP),
    ):
        patcher = mock.patch.object(dc, name, value)
        patcher.start()
        testcase.addCleanup(patcher.stop)
