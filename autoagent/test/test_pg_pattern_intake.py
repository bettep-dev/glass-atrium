"""Contract tests for the PG proposal-generation intake (AP-2).

``read_user_pending_patterns`` in ``autoagent/daemon_cycle.py`` reads intake
rows from PG ``core.learning_log`` via
``hooks/_pg_learning_dualwrite.read_pending_learning_patterns`` — the same
module whose ``upsert_learning_pattern`` the aggregator writes through, so
write target and read target cannot diverge. Protected invariants:
(1) a pattern written through the aggregator upsert is visible to the intake
    (write-target == read-target);
(2) rename contract — every agent in returned patterns is an ``agents/*.md``
    stem, and a roster-mismatch row produces a WARN record (stderr line +
    ``eval_result='roster-mismatch'`` loop-event envelope), never a silent skip;
(3) roster drop — a writing cycle moves each off-roster row to ``dormant``
    with reason ``roster-mismatch``; a no-write cycle and an unreadable roster
    move none.

Live-PG classes run only on the ephemeral cluster ``live-pg-ephemeral.bats``
builds (elsewhere they skip, never touching an install's live database) and
insert fixtures in an open, never-committed transaction (rolled back on
teardown — the database is left byte-identical; no DELETE
needed). Loop-event emission is captured by a recorder in place of
``_invoke_pg_helper``, so no test writes ``core.autoagent_loop_events``.

Mirrors the deleted autoagent/test conventions (unittest, ``sys.path``
insertion). Run with either runner:
    uv run --with pytest pytest autoagent/test/test_pg_pattern_intake.py -v
    python3 -m unittest autoagent.test.test_pg_pattern_intake -v

CID: 2026-06-10T0810_atrium-normalize_b3f1
"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HOOKS_DIR = _REPO_ROOT / "hooks"
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_AGENTS_DIR = _REPO_ROOT / "agents"

# The helper MUST enter sys.modules before daemon_cycle imports it, so both the
# test and the daemon bind to ONE module object and a single psycopg patch
# covers the upsert (write) and the intake (read).
if str(_HOOKS_DIR) not in sys.path:
    sys.path.insert(0, str(_HOOKS_DIR))
if str(_AUTOAGENT_DIR) not in sys.path:
    sys.path.insert(0, str(_AUTOAGENT_DIR))
# unittest discover and ``-m unittest`` from another cwd leave this directory off sys.path.
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from _pg_seal import get_ephemeral_connection, get_seam_owner, seal_pg_reach, set_install_tree

_IMPORT_ERROR = SimpleNamespace(pgdw=None, dc=None)
try:
    import _pg_learning_dualwrite as pgdw
except Exception as exc:  # noqa: BLE001 — psycopg absent → skip, not error
    pgdw = None  # type: ignore[assignment]  # sentinel consumed by skipIf only
    _IMPORT_ERROR.pgdw = exc
# daemon_cycle imports without psycopg (degraded leg) → the stub-reader classes still run.
try:
    import daemon_cycle as dc
    from daemon_config import TierKnobs
except Exception as exc:  # noqa: BLE001 — daemon import broken → skip, not error
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR.dc = exc

_PROBE_AGENT = "ap2-probe-agent"
_PROBE_SIGNATURE = f"ap2 intake contract probe|{_PROBE_AGENT}"
_KEYLESS_AGENT = "ap2-keyless-probe-agent"
_KEYLESS_SIGNATURE = f"ap2 keyless probe|{_KEYLESS_AGENT}"
_ROSTER_AGENT = "glass-atrium-dev-python"
_ROSTER_SIGNATURE = f"ap2 roster probe|{_ROSTER_AGENT}"
_MISMATCH_AGENT = "ap2-no-such-agent"
_MISMATCH_SIGNATURE = f"ap2 mismatch probe|{_MISMATCH_AGENT}"
_DORMANCY = SimpleNamespace(
    AGENT="ap2-retired-agent",
    SIGNATURE="ap2 roster drop probe|ap2-retired-agent",
)


class _RecordingCursor:
    def __init__(self, log: list[tuple[str, tuple]]) -> None:
        self._log = log

    def __enter__(self) -> _RecordingCursor:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def execute(self, sql: str, params: tuple = ()) -> None:
        self._log.append((sql, params))

    def fetchall(self) -> list:
        return []

    def fetchone(self) -> tuple:
        # answers the metric_key column-existence probe
        return (True,)


class _RecordingConn:
    def __init__(self, log: list[tuple[str, tuple]]) -> None:
        self._log = log

    def __enter__(self) -> _RecordingConn:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def cursor(self) -> _RecordingCursor:
        return _RecordingCursor(self._log)


class _NonCommittingConn:
    """Hand the helper an already-open transaction; swallow its context exit AND
    its commit so nothing persists — the owning test rolls back instead.
    """

    def __init__(self, conn: object) -> None:
        self._conn = conn

    def __enter__(self) -> _NonCommittingConn:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def cursor(self):  # noqa: ANN201 — real psycopg cursor, type lives upstream
        return self._conn.cursor()

    def commit(self) -> None:
        # upsert_learning_pattern commits inside its _do(); the fixture
        # transaction must stay open until the class-level rollback.
        return None


@unittest.skipIf(pgdw is None, f"import failed: {_IMPORT_ERROR.pgdw}")
class TestIntakeSqlShape(unittest.TestCase):
    """The intake predicate is baked into the helper's single SELECT."""

    def setUp(self) -> None:
        self._log: list[tuple[str, tuple]] = []
        stub = SimpleNamespace(connect=lambda *a, **k: _RecordingConn(self._log))
        patcher = mock.patch.object(pgdw, "psycopg", stub)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_when_intake_reads_then_select_carries_status_and_tier_predicate(
        self,
    ) -> None:
        pgdw.read_pending_learning_patterns()
        intake_selects = [
            sql for sql, _ in self._log if "FROM core.learning_log" in sql
        ]
        self.assertEqual(
            len(intake_selects), 1, "helper must execute exactly one intake SELECT"
        )
        sql = intake_selects[0]
        self.assertIn("FROM core.learning_log", sql)
        self.assertIn("status = 'identified'", sql)
        self.assertIn("'user-pending'", sql)
        self.assertIn("'llm'", sql)
        self.assertIn("ORDER BY frequency DESC", sql)


class _LivePgFixture(unittest.TestCase):
    """Shared never-committed-transaction harness for the live-PG classes."""

    conn = None

    @classmethod
    def setUpClass(cls) -> None:
        if pgdw is None:
            raise unittest.SkipTest(f"import failed: {_IMPORT_ERROR.pgdw}")
        cls.conn = get_ephemeral_connection()
        cls.addClassCleanup(cls._rollback_and_close)

        stub = SimpleNamespace(connect=lambda *a, **k: _NonCommittingConn(cls.conn))
        cls._patcher = mock.patch.object(pgdw, "psycopg", stub)
        cls._patcher.start()
        cls.addClassCleanup(cls._patcher.stop)

    @classmethod
    def _rollback_and_close(cls) -> None:
        if cls.conn is not None:
            cls.conn.rollback()
            cls.conn.close()

    def setUp(self) -> None:
        # Loop-event recorder — keeps mismatch envelopes observable while
        # guaranteeing the test writes nothing to core.autoagent_loop_events.
        self.emitted: list[dict] = []

        def _record(envelope: dict) -> bool:
            self.emitted.append(envelope)
            return True

        patcher = mock.patch.object(dc.loop_emit, "_invoke_pg_helper", _record)
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def _upsert_probe(
        signature: str, agent: str, frequency: int, metric_key: str | None = None
    ) -> None:
        # The exact function learning-aggregator.py writes through
        # (_pg_upsert_learning_pattern) — the write side of the contract.
        pgdw.upsert_learning_pattern(
            pattern_signature=signature,
            discovered_date=date.today(),
            frequency=frequency,
            agent=agent,
            status="identified",
            approval_tier="user-pending",
            metric_key=metric_key,
        )

    @staticmethod
    def _read_with_probe_roster(agent: str, *, live: bool = False) -> list:
        """Intake under a roster of `agent` alone, so that probe row is the whole intake."""
        with tempfile.TemporaryDirectory() as tmp:
            agents_dir = Path(tmp)
            (agents_dir / f"{agent}.md").write_text("# probe", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()):
                return dc.read_user_pending_patterns(
                    Path(tmp) / "no-such-learning-log.md",
                    dc.UNLIMITED_AGENTS,
                    agents_dir=agents_dir,
                    live=live,
                )


class TestAggregatorUpsertVisibleToIntake(_LivePgFixture):
    """Write-target == read-target: an aggregator upsert reaches the intake."""

    def test_when_pattern_upserted_then_intake_returns_it(self) -> None:
        self._upsert_probe(
            _PROBE_SIGNATURE, _PROBE_AGENT, frequency=9999, metric_key="budget_overage"
        )
        patterns = self._read_with_probe_roster(_PROBE_AGENT)

        # Probe roster contains ONLY the probe agent → live rows either mismatch
        # (recorded, skipped) or are cross-cutting (skipped) — the probe row is
        # the entire intake.
        self.assertEqual([p.agent for p in patterns], [_PROBE_AGENT])
        probe = patterns[0]
        self.assertEqual(probe.label, "ap2 intake contract probe")
        self.assertEqual(probe.frequency, "9999")
        self.assertEqual(probe.date, date.today().isoformat())
        self.assertEqual(probe.status, "identified")
        self.assertEqual(probe.tier, "user-pending")
        self.assertEqual(probe.metric_key, "budget_overage")
        self.assertTrue(probe.raw_line.startswith("pg:learning_log:"))

    def test_when_pattern_upserted_without_a_key_then_intake_skips_it_loudly(
        self,
    ) -> None:
        self._upsert_probe(_KEYLESS_SIGNATURE, _KEYLESS_AGENT, frequency=9997)
        patterns = self._read_with_probe_roster(_KEYLESS_AGENT)

        self.assertEqual(patterns, [])
        skipped = [
            env["args"]["agent"]
            for env in self.emitted
            if env.get("args", {}).get("eval_result") == "no-metric-key"
        ]
        self.assertIn(_KEYLESS_AGENT, skipped)


class TestIntakeRosterRenameContract(_LivePgFixture):
    """Every intake agent is an agents/*.md stem; mismatches WARN, never silent."""

    def _read_with_real_roster(self) -> tuple[list, str]:
        self._upsert_probe(
            _ROSTER_SIGNATURE,
            _ROSTER_AGENT,
            frequency=9999,
            metric_key="budget_overage",
        )
        self._upsert_probe(_MISMATCH_SIGNATURE, _MISMATCH_AGENT, frequency=9998)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            patterns = dc.read_user_pending_patterns(
                Path("/no-such-learning-log.md"),
                dc.UNLIMITED_AGENTS,
                agents_dir=_AGENTS_DIR,
                live=False,
            )
        return patterns, stderr.getvalue()

    def test_when_intake_reads_then_every_agent_is_a_roster_stem(self) -> None:
        patterns, _ = self._read_with_real_roster()
        roster = {p.stem for p in _AGENTS_DIR.glob("*.md")}
        self.assertTrue(patterns, "intake must return the roster probe at minimum")
        self.assertTrue(
            all(p.agent in roster for p in patterns),
            f"non-roster agents leaked into intake: "
            f"{[p.agent for p in patterns if p.agent not in roster]}",
        )
        self.assertIn(_ROSTER_AGENT, {p.agent for p in patterns})
        self.assertNotIn(_MISMATCH_AGENT, {p.agent for p in patterns})

    def test_when_agent_mismatches_roster_then_warn_record_is_emitted(self) -> None:
        _, stderr_text = self._read_with_real_roster()
        self.assertIn("WARN: intake roster mismatch", stderr_text)
        self.assertIn(_MISMATCH_AGENT, stderr_text)

        mismatch_events = [
            env["args"]
            for env in self.emitted
            if env.get("op") == "write_autoagent_loop_event"
            and env.get("args", {}).get("eval_result") == "roster-mismatch"
        ]
        self.assertIn(_MISMATCH_AGENT, [args["agent"] for args in mismatch_events])
        probe_args = next(
            args for args in mismatch_events if args["agent"] == _MISMATCH_AGENT
        )
        self.assertEqual(probe_args["changes_added"], 0)
        self.assertEqual(probe_args["changes_removed"], 0)


class TestRosterMismatchDormantOnLivePg(_LivePgFixture):
    """The roster drop's real write: the off-roster row leaves intake as 'dormant'."""

    def test_when_a_writing_read_meets_an_off_roster_row_then_it_is_stored_dormant(
        self,
    ) -> None:
        self._upsert_probe(
            _DORMANCY.SIGNATURE, _DORMANCY.AGENT, frequency=9996, metric_key="budget_overage"
        )
        self._read_with_probe_roster(_ROSTER_AGENT, live=True)

        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT status::text, last_transition_reason FROM core.learning_log "
                "WHERE pattern_signature = %s",
                (_DORMANCY.SIGNATURE,),
            )
            self.assertEqual(cur.fetchall(), [("dormant", "roster-mismatch")])


def _intake_row(agent: str, row_id: int = 900001) -> dict:
    """One stub reader-shaped intake row (read_pending_learning_patterns contract)."""
    return {
        "id": row_id,
        "agent": agent,
        "pattern_signature": f"alias probe|{agent}",
        "frequency": 3,
        "status": "identified",
        "discovered_date": date(2026, 7, 1),
        "metric_key": "budget_overage",
    }


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR.dc}")
class TestIntakeRosterAlias(unittest.TestCase):
    """Bare↔prefixed alias rows rewrite Pattern.agent to the REAL roster stem
    (canonical = glass-atrium-<bare>); unresolvable rows keep the loud-fail
    WARN path. Stub reader + recorded loop events — no PG."""

    def _intake(
        self, rows: list[dict], stems: tuple[str, ...]
    ) -> tuple[list, list, str]:
        events: list[dict] = []
        pg_reach = seal_pg_reach(self)
        with tempfile.TemporaryDirectory() as d:
            agents_dir = Path(d)
            for stem in stems:
                (agents_dir / f"{stem}.md").write_text("probe", encoding="utf-8")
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

    def test_when_bare_agent_and_prefixed_stem_then_agent_rewritten(self) -> None:
        patterns, events, stderr_text = self._intake(
            [_intake_row("dev-shell")], ("glass-atrium-dev-shell",)
        )
        self.assertEqual(len(patterns), 1)
        self.assertEqual(patterns[0].agent, "glass-atrium-dev-shell")
        self.assertEqual(events, [], "aliased row must not emit a mismatch event")
        self.assertNotIn("roster mismatch", stderr_text)

    def test_when_prefixed_agent_and_bare_stem_then_agent_rewritten(self) -> None:
        patterns, _, _ = self._intake(
            [_intake_row("glass-atrium-dev-shell")], ("dev-shell",)
        )
        self.assertEqual(len(patterns), 1)
        self.assertEqual(patterns[0].agent, "dev-shell")

    def test_when_exact_roster_stem_then_agent_untouched(self) -> None:
        patterns, _, _ = self._intake(
            [_intake_row("glass-atrium-dev-shell")], ("glass-atrium-dev-shell",)
        )
        self.assertEqual(len(patterns), 1)
        self.assertEqual(patterns[0].agent, "glass-atrium-dev-shell")

    def test_when_no_alias_resolves_then_warn_path_kept(self) -> None:
        # A task_type leaked into the agent column must still loud-fail skip —
        # the alias try must not weaken the roster gate.
        patterns, events, stderr_text = self._intake(
            [_intake_row("bug-fix")], ("glass-atrium-dev-shell",)
        )
        self.assertEqual(patterns, [])
        self.assertIn("WARN: intake roster mismatch", stderr_text)
        self.assertTrue(
            any(
                env.get("args", {}).get("eval_result") == "roster-mismatch"
                for env in events
            ),
            f"missing roster-mismatch loop event: {events}",
        )

    def test_when_alias_helper_then_both_directions_and_none(self) -> None:
        roster = frozenset({"glass-atrium-dev-shell", "dev-python"})
        self.assertEqual(
            dc._get_roster_alias("dev-shell", roster), "glass-atrium-dev-shell"
        )
        self.assertEqual(
            dc._get_roster_alias("glass-atrium-dev-python", roster), "dev-python"
        )
        self.assertIsNone(dc._get_roster_alias("bug-fix", roster))


class _RosterDropHarness(unittest.TestCase):
    """Sealed stub reader; the status writer and the loop emit record instead of writing."""

    def setUp(self) -> None:
        self.pg_reach = seal_pg_reach(self)
        self.moves: list[tuple[int, str, str]] = []
        self.move_outcome = "moved"
        self.rows: list[dict] = []
        # After the seal: these patches stand in for the DB boundary.
        for name, value in (
            ("HAS_PG_PATTERN_READ", True),
            ("_pg_read_pending_patterns", lambda: list(self.rows)),
            ("_invoke_pg_helper", lambda _envelope: True),
            ("_pg_put_learning_pattern_status", self._record_move),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _record_move(self, pattern_id: int, status: str, reason: str):
        self.moves.append((pattern_id, status, reason))
        # Stands in for the writer's TransitionResult; the daemon reads only `.outcome`.
        return SimpleNamespace(outcome=self.move_outcome, row_id=pattern_id)

    def _read(self, stems: tuple[str, ...], *, live: bool) -> str:
        with tempfile.TemporaryDirectory() as d:
            agents_dir = Path(d) / "agents"
            agents_dir.mkdir()
            for stem in stems:
                (agents_dir / f"{stem}.md").write_text("probe", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                dc.read_user_pending_patterns(
                    agents_dir / "unused-log.md", 10, agents_dir=agents_dir, live=live
                )
        return stderr.getvalue()


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR.dc}")
class TestRosterMismatchMovesRowDormant(_RosterDropHarness):
    """A writing read moves exactly the off-roster rows to the non-terminal 'dormant' status."""

    def test_when_a_writing_read_runs_then_only_off_roster_rows_move_dormant(self) -> None:
        self.rows = [
            _intake_row("bug-fix", row_id=950001),
            _intake_row("glass-atrium-dev-python", row_id=950002),
            _intake_row("dev-shell", row_id=950003),
        ]
        self._read(("glass-atrium-dev-python", "glass-atrium-dev-shell"), live=True)
        self.assertEqual(self.moves, [(950001, "dormant", "roster-mismatch")])
        self.assertEqual(self.pg_reach, [])

    # An unreadable roster validates nothing, so it must not retire every row either.
    def test_when_the_roster_reads_empty_then_no_row_moves(self) -> None:
        self.rows = [_intake_row("bug-fix", row_id=950011)]
        self._read((), live=True)
        self.assertEqual(self.moves, [])
        self.assertEqual(self.pg_reach, [])

    def test_when_the_move_never_completes_then_it_is_reported_loudly(self) -> None:
        self.rows = [_intake_row("bug-fix", row_id=950021)]
        self.move_outcome = dc.pg_access.TRANSITION_FAILED
        stderr_text = self._read(("glass-atrium-dev-python",), live=True)
        self.assertIn("WARN: roster mismatch", stderr_text)
        self.assertIn("learning_log id=950021", stderr_text)
        self.assertEqual(self.pg_reach, [])


@unittest.skipIf(dc is None, f"import failed: {_IMPORT_ERROR.dc}")
class RosterMismatchCycleWiringTest(_RosterDropHarness):
    """The cycle moves off-roster rows with no opt-in; a --dry-run cycle moves none."""

    def setUp(self) -> None:
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "agents").mkdir()
        (self.root / "agents" / "glass-atrium-dev-python.md").write_text(
            "probe", encoding="utf-8"
        )
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        set_install_tree(self)
        self.rows = [_intake_row("bug-fix", row_id=950031)]
        # Knobs load at import from this install's daemon-config.json → pin all unset.
        # The pause gate reads (and expires) the install's own update-state flag → off.
        unset = TierKnobs("", "")
        for patcher in (
            mock.patch.object(dc, "KNOB_ERRORS", {}),
            mock.patch.dict(dc.TIER_KNOBS, {"worker": unset, "pre_verify": unset}),
            mock.patch.object(dc, "HAS_PAUSE_LIB", False),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_when_a_writing_cycle_runs_then_the_off_roster_row_moves_dormant(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            dc.run_cycle(
                log_path=self.root / "learning-log.md",
                agents_dir=self.root / "agents",
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=False,
            )
        self.assertEqual(self.moves, [(950031, "dormant", "roster-mismatch")])
        self.assertEqual(self.pg_reach, [])

    def test_when_a_dry_run_cycle_runs_then_no_row_moves(self) -> None:
        argv = [
            "--dry-run",
            "--log-path", str(self.root / "learning-log.md"),
            "--agents-dir", str(self.root / "agents"),
        ]
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
            rc = dc._main(argv)
        self.assertEqual(rc, 0, stderr.getvalue())
        self.assertEqual(self.moves, [])
        self.assertIn("learning_log id=950031 would move to dormant", stderr.getvalue())
        self.assertEqual(self.pg_reach, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
