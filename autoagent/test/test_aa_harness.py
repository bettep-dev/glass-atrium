"""A/A harness: the start, the restart rows its fingerprint drives, and the result.

An install's first A/A opens at a writing cycle on a ledger holding no aa-start row, any later
one through --aa-start; its fingerprint is the installed manifest's scoped hashes. While it is
open each writing cycle compares the fingerprint and writes an
aa-restart row when it moved or cannot be read. Once its window's duration ends, a cycle
writes one arm-difference design-effect row per agent and row key, the instrument verdict
row and the aa-result row. Every row outside the live class is
database-free under ``seal_pg_reach``; the ledger is an in-memory append-only fake behind the
writer and connection seams. The live classes run the open-state, join-coverage and spool-close
reads' SQL, the close-count writer and the live fixture's own connect, on the cluster
``autoagent/test/live-pg-ephemeral.bats`` provisions and skip elsewhere.

Run with either runner:
    uv run --with pytest pytest autoagent/test/test_aa_harness.py -v
    python3 -m unittest autoagent.test.test_aa_harness -v
"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import importlib.util
import io
import itertools
import json
import math
import os
import re
import shutil
import signal
import site
import subprocess
import sys
import tempfile
import unittest
import uuid
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta, UTC
from pathlib import Path
from types import SimpleNamespace
from typing import NamedTuple
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_TEST_DIR = Path(__file__).resolve().parent

for _anchor in (
    _REPO_ROOT / "hooks",
    _REPO_ROOT / "autoagent",
    _REPO_ROOT / "autoagent" / "lib",
    _REPO_ROOT / "scripts" / "test",
    _TEST_DIR,
):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import _pg_stub_backend as stub
import daemon_cycle as dc
import trial_design
from _outcome_signal import SpawnFacts, is_floor_half
from _pg_seal import (
    get_connection,
    get_ephemeral_connection,
    get_seam_owner,
    put_install_config,
    read_canary,
    seal_pg_reach,
)

_NOW = datetime(2026, 10, 7, 4, 30, tzinfo=UTC)
_CYCLE_DATE = "2026-10-07"
_MIGRATION = SimpleNamespace(
    LEDGER="monitor/prisma/migrations/20261008000000_add_trial_ledger_and_cycle_verdicts/migration.sql",
    CRITERION="monitor/prisma/migrations/20260611000000_init_squashed/migration.sql",
    OTHER="monitor/prisma/migrations/20260620000000_add_cost_events/migration.sql",
)
_SCOPED = {
    "hooks/inject-scope-rules.sh": "1" * 64,
    "autoagent/daemon_cycle.py": "2" * 64,
    "agents/glass-atrium-dev-python.md": "3" * 64,
    _MIGRATION.LEDGER: "4" * 64,
    _MIGRATION.CRITERION: "8" * 64,
}
_UNSCOPED = {
    "hooks/enforce-commit-guard.sh": "5" * 64,
    _MIGRATION.OTHER: "6" * 64,
    "rules/glass-atrium/core-security.md": "7" * 64,
}
# 14 days, 28 when any of the five busiest agents has < 200 spawns
_DURATION = {
    "days": 14,
    "extended_days": 28,
    "busiest_agents": 5,
    "minimum_spawns": 200,
}


class _LedgerRow(NamedTuple):
    id: int
    trial_key: str | None
    event: str
    actor: str
    payload: dict
    dedupe_key: str | None
    agent: str | None
    recorded_at: datetime


class _Outcome(NamedTuple):
    agent: str
    record_ts: datetime
    agent_id: str | None
    session_id: str | None


class _SpoolClose(NamedTuple):
    """A manifest-spool-closed loop-event row; NULL counts = written before the count columns."""

    spool: str
    event_ts: datetime
    lines_read: int | None
    lines_without_row: int | None


class _UndefinedColumn(Exception):
    """psycopg's UndefinedColumn as the sink read meets it: SQLSTATE 42703."""

    sqlstate = "42703"


class _Ledger:
    """core.autoagent_trial_ledger as the writer and the open-state read see it: append-only,
    a taken dedupe_key adds no row (ON CONFLICT DO NOTHING), payload stored as JSON."""

    def __init__(self) -> None:
        self.rows: list[_LedgerRow] = []
        self.refused: list[str] = []
        self.faulted: set[str] = set()
        self.read_fault: Exception = ConnectionError("PG unreachable")
        self.write_fault: Exception | None = None
        self.faulted_events: set[str] = set()  # events whose writes fault, the rest land
        self.is_key_taken = False
        self.clock = _NOW  # recorded_at of the next row
        self.outcomes: list[_Outcome] = []
        self.manifest_agent_ids: set[str] = set()
        self.closes: list[_SpoolClose] = []
        self.is_count_absent = False  # a schema without lines_read / lines_without_row
        self.is_open_trial_read_faulted = False
        # read only by a writing cycle's regression gate and discharge
        self.answered_empty = frozenset(
            {
                dc._REGRESSION_WARNINGS_SELECT_SQL,
                dc._REGRESSION_PROPOSALS_SELECT_SQL,
                dc._APPLIED_FOR_DISCHARGE_SELECT_SQL,
            }
        )

    def write(
        self,
        event,
        actor,
        payload,
        *,
        trial_key=None,
        dedupe_key=None,
        agent=None,
        **_columns,
    ):
        if self.write_fault is not None:
            raise self.write_fault
        if event in self.faulted_events:
            raise ConnectionError("PG unreachable")
        if self.is_key_taken or (
            dedupe_key is not None
            and any(row.dedupe_key == dedupe_key for row in self.rows)
        ):
            return 0
        stored = json.loads(json.dumps(payload))
        self.rows.append(
            _LedgerRow(
                len(self.rows) + 1,
                trial_key,
                event,
                actor,
                stored,
                dedupe_key,
                agent,
                self.clock,
            )
        )
        return 1

    def connect(self) -> contextlib.nullcontext:
        return contextlib.nullcontext(_LedgerCursor(self))

    def get_rows(self, event: str) -> list[_LedgerRow]:
        return [row for row in self.rows if row.event == event]

    def read_open_trials(self) -> dict[str, list[int]]:
        """Agent → proposal ids of its live pre-registrations with no :decision row."""
        if self.is_open_trial_read_faulted:
            raise ConnectionError("PG unreachable")
        keys = {row.dedupe_key for row in self.rows}
        open_trials: dict[str, list[int]] = {}
        for row in self.get_rows(stub.get_trial_ledger().EVENT.LIVE_PREREGISTRATION):
            if f"{row.trial_key}:decision" not in keys:
                open_trials.setdefault(row.agent, []).append(row.payload["proposal_id"])
        return open_trials


class _LedgerCursor:
    def __init__(self, ledger: _Ledger) -> None:
        self.ledger = ledger
        self.result: list[tuple] = []

    def cursor(self) -> contextlib.nullcontext:
        return contextlib.nullcontext(self)

    def execute(self, statement: str, params: dict | tuple = ()) -> None:
        if statement in self.ledger.faulted:
            raise self.ledger.read_fault
        if statement == dc.AA.SQL.LATEST_START:
            assert isinstance(params, dict), (
                "the open-state read binds named parameters"
            )
            self.result = self._get_latest_start(params)
        elif statement == dc.AA.SQL.INVALIDATION:
            self.result = [self._get_invalidation(params)]
        elif statement == dc.AA.SQL.JOIN_COVERAGE:
            self.result = [self._get_join_counts(params)]
        elif statement == dc.AA.SQL.SPOOL_CLOSES:
            self.result = self._get_spool_closes(params)
        elif statement in self.ledger.answered_empty:
            self.result = []
        elif statement == dc.AA.SQL.EXTENSION:
            self.result = [
                (
                    any(
                        row.event == params["event"]
                        and row.dedupe_key == params["dedupe_key"]
                        for row in self.ledger.rows
                    ),
                )
            ]
        elif statement == dc.AA.SQL.VERDICT_DAYS:
            self.result = [
                (row.payload["window_days"],)
                for row in self.ledger.rows
                if row.event == params["event"] and row.dedupe_key == params["dedupe_key"]
            ]
        elif statement == dc.AA.SQL.STANDING:
            self.result = [self._get_standing(params)]
        else:
            self.ledger.refused.append(statement)
            raise AssertionError(f"statement outside the ledger fake: {statement[:80]}")

    def _get_latest_start(self, params: dict) -> list[tuple]:
        rows = self.ledger.rows
        starts = [row for row in rows if row.event == params["start"]]
        if not starts:
            return []
        start = starts[-1]
        is_closed = any(
            (row.event, row.dedupe_key)
            in (
                (params["result"], f"{params['result_prefix']}{start.id}"),
                (params["invalidation"], f"{params['invalidation_prefix']}{start.id}"),
            )
            for row in rows
        )
        newest = [
            row
            for row in rows
            if row.event in params["fingerprinted"] and row.id >= start.id
        ][-1]
        return [
            (
                start.id,
                is_closed,
                newest.payload["fingerprint"],
                newest.recorded_at,
                start.payload["duration"],
                newest.id,
            )
        ]

    def _get_standing(self, params: dict) -> tuple[str | None, str | None, str | None]:
        rows = self.ledger.rows
        overalls = [
            row.payload.get("overall")
            for row in rows
            if row.event == params["result"] and row.dedupe_key == params["result_key"]
        ]
        restarts = [
            row for row in rows if row.event == params["restart"] and row.id == params["salt_id"]
        ]
        return (
            overalls[0] if overalls else None,
            restarts[0].payload["reason"] if restarts else None,
            restarts[0].dedupe_key if restarts else None,
        )

    def _get_invalidation(self, params: dict) -> tuple[bool, str | None]:
        rows = self.ledger.rows
        causes = [
            row.payload["cause"]
            for row in rows
            if row.event == params["event"] and row.dedupe_key == params["dedupe_key"]
        ]
        is_started = any(
            row.event == params["start"] and row.id == params["start_id"] for row in rows
        )
        return is_started, causes[0] if causes else None

    def _get_join_counts(self, params: dict) -> tuple[int, int]:
        outcomes = [
            outcome
            for outcome in self.ledger.outcomes
            if outcome.agent in params["agents"]
            and params["start"] <= outcome.record_ts < params["end"]
        ]
        joined = [
            outcome
            for outcome in outcomes
            if outcome.session_id is not None
            and outcome.agent_id in self.ledger.manifest_agent_ids
        ]
        return len(outcomes), len(joined)

    def _get_spool_closes(self, params: dict) -> list[tuple]:
        if self.ledger.is_count_absent:
            raise _UndefinedColumn('column "lines_read" does not exist')
        assert params["event"] == dc.MANIFEST_SPOOL_CLOSED_EVAL_RESULT
        return [
            (close.spool, close.lines_read, close.lines_without_row)
            for close in self.ledger.closes
            if close.event_ts >= params["start"]
        ]

    def fetchone(self) -> tuple | None:
        return self.result[0] if self.result else None

    def fetchall(self) -> list[tuple]:
        return list(self.result)


# synthetic owner break-evens, no recorded figure: dev-python ≤ DECIDABLE → excluded, named
_REFERENCE_BREAK_EVENS = {"glass-atrium-dev-python": 0.5}


class _AaFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.pg_reach = seal_pg_reach(self)
        self.ledger = _Ledger()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.scratch = Path(tmp.name)
        self.root = self.scratch / "install"
        self._install()
        # the canary files land under the sandboxed data root, for the fixture's roster
        self.data_root = self.scratch / "data-root"
        self.canary_dir = self.data_root / "data" / "learning" / "canary"
        self.reference_path = self.data_root / "data" / "learning" / "instrument-reference.json"
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.data_root)})
        env.start()
        self.addCleanup(env.stop)
        self.agents_dir = self.scratch / "agents"
        self.agents_dir.mkdir()
        for stem in _ROSTER:
            (self.agents_dir / f"{stem}.md").write_text("# body\n", encoding="utf-8")
        # the installed agents dir also holds the charter, a rules file no spawn ever types
        (self.agents_dir / "GLASS_ATRIUM_GLOBAL_RULES.md").write_text("# rules\n", encoding="utf-8")
        # after the seal: ledger connection and writer = the DB boundary
        for name, value in (
            ("HAS_PG_LOOP_WRITE", True),
            ("_pg_connect", lambda: self.ledger.connect()),
            ("_pg_write_trial_ledger_row", lambda *a, **k: self.ledger.write(*a, **k)),
            ("_pg_read_open_trials", lambda: self.ledger.read_open_trials()),
            # no won trial is stored here → the held trials are the open ones
            ("_pg_read_held_trials", lambda: self.ledger.read_open_trials()),
            ("_get_utc_now", lambda: _NOW),
            ("_INSTALL_ROOT", self.root),
            ("DEFAULT_AGENTS_DIR", self.agents_dir),
        ):
            self._patch(name, value)
        self._patch(
            "TRIAL_LEDGER", stub.get_trial_ledger(), create=not hasattr(dc.pg_access, "TRIAL_LEDGER")
        )
        # armed loop flag → the trial decision step reads the fragment, unbound without psycopg
        self._patch(
            "_PG_PROPOSAL_STATUS_SQL",
            stub.get_proposal_status_sql(),
            create=not hasattr(dc.pg_access, "_PG_PROPOSAL_STATUS_SQL"),
        )

    def _put_reference(self, body: str | dict[str, float]) -> None:
        """The owner's break-even file; a str body is written as is (a malformed file)."""
        self.reference_path.parent.mkdir(parents=True, exist_ok=True)
        text = body if isinstance(body, str) else json.dumps(body)
        self.reference_path.write_text(text, encoding="utf-8")

    def _patch(self, name: str, value: object, *, create: bool = False) -> None:
        patcher = mock.patch.object(get_seam_owner(name), name, value, create=create)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _install(self) -> None:
        """A fresh install root: manifest at the root, the migrations, live scoped files."""
        if self.root.exists():
            self.root.rename(self.scratch / f"retired-{uuid.uuid4().hex[:8]}")
        self.ledger = _Ledger()
        for path, text in (
            (
                _MIGRATION.LEDGER,
                'CREATE TABLE IF NOT EXISTS "core"."autoagent_trial_ledger" (',
            ),
            (_MIGRATION.CRITERION, 'CREATE TABLE "core"."outcomes" ('),
            (_MIGRATION.OTHER, 'CREATE TABLE "core"."cost_events" ('),
            ("agents/glass-atrium-dev-python.md", "# body\n"),
            ("autoagent/daemon_cycle.py", "# module\n"),
        ):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_text(text, encoding="utf-8")
        put_install_config(self.root, self.root)
        self._write_manifest({**_SCOPED, **_UNSCOPED})

    def _install_fresh(self, roster: tuple[str, ...] | None = None) -> None:
        """A fresh install on an empty ledger, with a data root and an agents dir of its own;
        the fixture roster unless one is given."""
        self._install()
        base = Path(tempfile.mkdtemp(dir=self.scratch))
        self.canary_dir = base / "data" / "learning" / "canary"
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(base)})
        env.start()
        self.addCleanup(env.stop)
        self.agents_dir = base / "agents"
        self.agents_dir.mkdir()
        for stem in roster or _ROSTER:
            (self.agents_dir / f"{stem}.md").write_text("# body\n", encoding="utf-8")
        self._patch("DEFAULT_AGENTS_DIR", self.agents_dir)

    def _get_canaries(self) -> dict[str, dict]:
        return {path.stem: read_canary(path) for path in sorted(self.canary_dir.glob("*.json"))}

    def _write_manifest(
        self, hashes: dict[str, str], *, version: str = "1.4.0"
    ) -> None:
        manifest = {"version": version, "files": sorted(hashes), "hashes": hashes}
        (self.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

    def _set_hash(self, path: str, digest: str) -> None:
        self._write_manifest({**_SCOPED, **_UNSCOPED, path: digest})

    def _open(self, duration: dict = _DURATION) -> None:
        """An open A/A started on the current scoped fingerprint."""
        self.ledger.write(
            stub.get_trial_ledger().EVENT.AA_START,
            stub.get_trial_ledger().ACTOR.AA,
            {
                "fingerprint": dict(_SCOPED),
                "started_at": self.ledger.clock.isoformat(),
                "duration": duration,
            },
            dedupe_key="aa-start:after:0",
        )

    def _start(self) -> tuple[int, str]:
        stderr = io.StringIO()
        with (
            contextlib.redirect_stderr(stderr),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            code = dc._main(["--aa-start"])
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.ledger.refused, [])
        return code, stderr.getvalue()

    def _cycle(self, cycle_date: str = _CYCLE_DATE, **sources: object) -> str:
        sources.setdefault("agents_dir", self.agents_dir)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            dc.run_aa_stage(cycle_date, **sources)
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.ledger.refused, [])
        return stderr.getvalue()

    def _get_restarts(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_RESTART)

    def _get_starts(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_START)


class AaStartTest(_AaFixture):
    def test_aa_start_writes_one_start_row_carrying_only_the_scoped_manifest_hashes(
        self,
    ) -> None:
        code, _ = self._start()

        self.assertEqual(code, 0)
        self.assertEqual(
            [
                (row.event, row.actor, row.trial_key, row.dedupe_key)
                for row in self.ledger.rows
            ],
            [("aa-start", "daemon-cycle-aa", None, "aa-start:after:0")],
        )
        self.assertEqual(
            self.ledger.rows[0].payload,
            {
                "fingerprint": _SCOPED,
                "started_at": _NOW.isoformat(),
                "duration": _DURATION,
            },
        )

    def test_a_start_after_a_closed_aa_is_keyed_on_that_start_so_a_racing_start_lands_nothing(
        self,
    ) -> None:
        self._open()
        self.ledger.write(
            stub.get_trial_ledger().EVENT.AA_RESULT,
            stub.get_trial_ledger().ACTOR.AA,
            {"overall": "pass"},
            dedupe_key="aa-result:1",
        )

        code, _ = self._start()

        self.assertEqual(code, 0)
        self.assertEqual(
            [row.dedupe_key for row in self._get_starts()],
            ["aa-start:after:0", "aa-start:after:1"],
        )


class AaStartRefusalTest(_AaFixture):
    def test_each_refusal_exits_with_the_refusal_code_and_its_named_reason_writing_nothing(
        self,
    ) -> None:
        def manifest() -> Path:  # per row: _install rebinds the root's contents
            return self.root / "manifest.json"

        rows = (
            ("manifest missing", lambda: manifest().unlink(), "manifest-unreadable"),
            (
                "manifest not JSON",
                lambda: manifest().write_text("{", encoding="utf-8"),
                "manifest-unreadable",
            ),
            (
                "manifest without hashes",
                lambda: manifest().write_text('{"version": "1.4.0"}', encoding="utf-8"),
                "manifest-unreadable",
            ),
            (
                "manifest with no scoped entry",
                lambda: self._write_manifest(dict(_UNSCOPED)),
                "manifest-unreadable",
            ),
            (
                "a manifest-listed migration unreadable",
                lambda: (self.root / _MIGRATION.LEDGER).unlink(),
                "manifest-unreadable",
            ),
            ("an A/A already open", self._open, "already-open"),
            (
                "a concurrent start took the start key",
                lambda: setattr(self.ledger, "is_key_taken", True),
                "already-open",
            ),
            (
                "the open-state read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.LATEST_START),
                "ledger-unreadable",
            ),
            (
                "the ledger write faults",
                lambda: setattr(
                    self.ledger, "write_fault", ConnectionError("PG unreachable")
                ),
                "ledger-unwritable",
            ),
            (
                "the PG helper did not import",
                lambda: self._patch("HAS_PG_LOOP_WRITE", False),
                "ledger-unwritable",
            ),
        )
        for name, arrange, reason in rows:
            with self.subTest(name):
                self._install()
                arrange()
                starts_before = len(self._get_starts())

                code, stderr_text = self._start()

                self.assertEqual(code, dc.ExitCode.AA_START_REFUSED)
                self.assertIn(f"--aa-start refused: {reason} — ", stderr_text)
                self.assertEqual(len(self._get_starts()), starts_before)
                self._patch("HAS_PG_LOOP_WRITE", True)

    def test_aa_start_takes_no_dry_run(self) -> None:
        with (
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(SystemExit),
        ):
            dc._main(["--aa-start", "--dry-run"])
        self.assertEqual(self.ledger.rows, [])


class AaInvalidationTest(_AaFixture):
    _CAUSE = "duplicate exposure in the shared spawn read"
    _CONFIRM = "--confirm-open-aa"

    def _invalidate(self, *args: str) -> tuple[int, str]:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = dc._main(["--aa-invalidate", *args])
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.ledger.refused, [])
        return code, stderr.getvalue()

    def _get_invalidations(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_INVALIDATION)

    def test_an_invalidation_records_the_start_and_its_cause_once_per_start_id(self) -> None:
        self._open()

        code, _ = self._invalidate("1", "--cause", self._CAUSE, self._CONFIRM)

        self.assertEqual(code, 0)
        self.assertEqual(
            [(row.actor, row.payload, row.dedupe_key) for row in self._get_invalidations()],
            [("daemon-cycle-aa", {"start_id": 1, "cause": self._CAUSE}, "aa-invalidation:1")],
        )

    def test_an_invalidated_open_start_reads_as_closed_restarts_nothing_and_admits_a_start(
        self,
    ) -> None:
        self._open()
        self._invalidate("1", "--cause", self._CAUSE, self._CONFIRM)
        self._set_hash(next(iter(_SCOPED)), "f" * 64)

        self._cycle()
        code, _ = self._start()

        self.assertEqual(self._get_restarts(), [])
        self.assertEqual(code, 0)
        self.assertEqual(
            [row.dedupe_key for row in self._get_starts()],
            ["aa-start:after:0", "aa-start:after:1"],
        )

    def test_each_refusal_exits_with_the_refusal_code_and_its_named_reason_writing_nothing(
        self,
    ) -> None:
        rows = (
            ("an unknown start id", ("9", "--cause", self._CAUSE), None, "unknown-start"),
            ("a missing cause", ("1",), None, "cause-missing"),
            ("an empty cause", ("1", "--cause", "  "), None, "cause-missing"),
            (
                "the start read faults",
                ("1", "--cause", self._CAUSE),
                lambda: self.ledger.faulted.add(dc.AA.SQL.INVALIDATION),
                "ledger-unreadable",
            ),
            (
                "the open-state read faults",
                ("1", "--cause", self._CAUSE, self._CONFIRM),
                lambda: self.ledger.faulted.add(dc.AA.SQL.LATEST_START),
                "ledger-unreadable",
            ),
            (
                "the ledger write faults",
                ("1", "--cause", self._CAUSE, self._CONFIRM),
                lambda: setattr(self.ledger, "write_fault", ConnectionError("PG unreachable")),
                "ledger-unwritable",
            ),
            (
                "the write lands nothing and no record reads back",
                ("1", "--cause", self._CAUSE, self._CONFIRM),
                lambda: setattr(self.ledger, "is_key_taken", True),
                "ledger-unwritable",
            ),
            (
                "the PG helper did not import",
                ("1", "--cause", self._CAUSE),
                lambda: self._patch("HAS_PG_LOOP_WRITE", False),
                "ledger-unwritable",
            ),
        )
        for name, args, arrange, reason in rows:
            with self.subTest(name):
                self._install()
                self._open()
                if arrange is not None:
                    arrange()

                code, stderr_text = self._invalidate(*args)

                self.assertEqual(code, dc.ExitCode.AA_INVALIDATION_REFUSED)
                self.assertIn(f"--aa-invalidate refused: {reason} — ", stderr_text)
                self.assertEqual(self._get_invalidations(), [])
                self._patch("HAS_PG_LOOP_WRITE", True)

    def test_aa_invalidate_takes_no_dry_run(self) -> None:
        with (
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(SystemExit),
        ):
            dc._main(["--aa-invalidate", "1", "--cause", self._CAUSE, "--dry-run"])
        self.assertEqual(self._get_invalidations(), [])


class AaRestartTest(_AaFixture):
    def test_an_open_aa_restarts_only_when_a_scoped_manifest_hash_moved(self) -> None:
        rows = (
            ("the scope-rules hook hash changes", "hooks/inject-scope-rules.sh", True),
            ("an autoagent module hash changes", "autoagent/daemon_cycle.py", True),
            ("an agent body hash changes", "agents/glass-atrium-dev-python.md", True),
            ("the ledger migration hash changes", _MIGRATION.LEDGER, True),
            (
                "a new autoagent file enters the manifest",
                "autoagent/lib/trial_design.py",
                True,
            ),
            *(
                (f"spawn- or evidence-path file {path} changes", path, True)
                for path in (
                    "hooks/hook-utils.sh",
                    "hooks/track-outcome.sh",
                    "hooks/_outcome_signal.py",
                    "hooks/_pg_learning_dualwrite.py",
                    "scripts/_pg_dual_write_daemon.py",
                )
            ),
            ("an unscoped hook hash changes", "hooks/enforce-commit-guard.sh", False),
            ("a migration on another criterion table changes", _MIGRATION.CRITERION, True),
            ("a migration naming no criterion table changes", _MIGRATION.OTHER, False),
            ("a rule file hash changes", "rules/glass-atrium/core-security.md", False),
        )
        for name, path, is_restart in rows:
            with self.subTest(name):
                self._install()
                self._open()
                self._set_hash(path, "f" * 64)

                self._cycle()

                expected = (
                    [
                        (
                            {
                                "start_id": 1,
                                "reason": "fingerprint-changed",
                                "fingerprint": {**_SCOPED, path: "f" * 64},
                            },
                            f"aa-restart:1:{_CYCLE_DATE}",
                        )
                    ]
                    if is_restart
                    else []
                )
                self.assertEqual(
                    [(row.payload, row.dedupe_key) for row in self._get_restarts()],
                    expected,
                )

    def test_live_writes_with_the_manifest_unchanged_never_restart(self) -> None:
        rows = (
            (
                "bytecode written under autoagent/",
                "autoagent/__pycache__/daemon_cycle.cpython-314.pyc",
                b"\x00\x0d\x0d\x0a bytecode",
            ),
            (
                "a live agent body edit (a block toggle)",
                "agents/glass-atrium-dev-python.md",
                b"# body\n<!-- trial block off -->\n",
            ),
            ("the manifest version moves alone", None, b""),
        )
        for name, path, data in rows:
            with self.subTest(name):
                self._install()
                self._open()
                if path is None:
                    self._write_manifest({**_SCOPED, **_UNSCOPED}, version="1.4.1")
                else:
                    (self.root / path).parent.mkdir(parents=True, exist_ok=True)
                    (self.root / path).write_bytes(data)

                self._cycle()

                self.assertEqual(self._get_restarts(), [])

    def test_a_restart_carries_the_new_fingerprint_that_later_cycles_compare_against(
        self,
    ) -> None:
        self._open()
        self._set_hash("autoagent/daemon_cycle.py", "f" * 64)

        self._cycle("2026-10-07")
        self._cycle("2026-10-08")
        self._set_hash("autoagent/daemon_cycle.py", "e" * 64)
        self._cycle("2026-10-09")

        self.assertEqual(
            [
                (
                    row.payload["fingerprint"]["autoagent/daemon_cycle.py"],
                    row.dedupe_key,
                )
                for row in self._get_restarts()
            ],
            [
                ("f" * 64, "aa-restart:1:2026-10-07"),
                ("e" * 64, "aa-restart:1:2026-10-09"),
            ],
        )

    def test_an_unreadable_manifest_restarts_once_per_cycle_date_until_it_reads_again(
        self,
    ) -> None:
        self._open()
        (self.root / "manifest.json").unlink()

        stderr_text = self._cycle("2026-10-07")
        self._cycle("2026-10-07")
        self._cycle("2026-10-08")
        self._write_manifest({**_SCOPED, **_UNSCOPED})
        self._cycle("2026-10-09")
        self._cycle("2026-10-10")

        self.assertIn("WARN: A/A harness — fingerprint unreadable", stderr_text)
        self.assertEqual(
            [
                (row.payload["reason"], row.payload["fingerprint"], row.dedupe_key)
                for row in self._get_restarts()
            ],
            [
                ("fingerprint-unreadable", None, "aa-restart:1:2026-10-07"),
                ("fingerprint-unreadable", None, "aa-restart:1:2026-10-08"),
                ("fingerprint-changed", _SCOPED, "aa-restart:1:2026-10-09"),
            ],
        )


class AaCycleStartTest(_AaFixture):
    """A writing cycle on a ledger holding no aa-start row opens the install's A/A on the
    explicit start's path; a start it cannot write WARNs by name and writes nothing."""

    def _get_opened(
        self, open_aa: Callable[[], object], roster: tuple[str, ...]
    ) -> tuple[list[_LedgerRow], dict[str, dict]]:
        self._install_fresh(roster)
        open_aa()
        return list(self.ledger.rows), self._get_canaries()

    def test_a_first_writing_cycle_opens_the_aa_an_explicit_start_opens_on_any_roster(
        self,
    ) -> None:
        self._put_reference(_REFERENCE_BREAK_EVENS)
        reference = set(dc._read_reference_break_evens() or {})
        rows = (
            ("the fixture roster", _ROSTER, True),
            (
                "a roster sharing no name with the instrument reference",
                ("acme-drafter", "acme-checker"),
                False,
            ),
        )
        for name, roster, is_referenced in rows:
            with self.subTest(name):
                self.assertEqual(bool(reference & set(roster)), is_referenced)
                explicit = self._get_opened(self._start, roster)

                cycled = self._get_opened(self._cycle, roster)

                self.assertEqual(cycled, explicit)
                (start,), canaries = cycled
                self.assertEqual(
                    (start.event, start.actor, start.dedupe_key),
                    ("aa-start", "daemon-cycle-aa", "aa-start:after:0"),
                )
                self.assertEqual(
                    {stem: (canary["salt"], canary["text"]) for stem, canary in canaries.items()},
                    {stem: (start.id, "") for stem in roster},
                )

    def test_of_two_racing_cycles_one_writes_the_aa_start_row_and_the_loser_keeps_the_winners_canaries(self) -> None:
        self._install_fresh()
        winner_canaries: dict[str, dict] = {}

        @contextlib.contextmanager
        def _read_then_the_other_start_lands() -> Iterator[_LedgerCursor]:
            with self.ledger.connect() as conn:
                yield conn
            # the other cycle's start and its canaries land right after this cycle's state read
            if not winner_canaries:
                self._open()
                (start,) = self._get_starts()
                for stem in _ROSTER:
                    dc.put_canary_file(stem, start.id, "", _NOW)
                winner_canaries.update(self._get_canaries())

        self._patch("_pg_connect", _read_then_the_other_start_lands)

        stderr_text = self._cycle()

        self.assertEqual([row.dedupe_key for row in self.ledger.rows], ["aa-start:after:0"])
        self.assertEqual(set(winner_canaries), set(_ROSTER))
        self.assertEqual(self._get_canaries(), winner_canaries)
        self.assertIn(
            "WARN: A/A harness — A/A not started: already-open — start key aa-start:after:0 "
            "taken by a concurrent start",
            stderr_text,
        )

    def test_a_start_that_cannot_be_written_warns_by_name_and_a_later_cycle_opens_it(
        self,
    ) -> None:
        rows = (
            (
                "the manifest unreadable",
                lambda: self._write_manifest(dict(_UNSCOPED)),
                lambda: self._write_manifest({**_SCOPED, **_UNSCOPED}),
                "manifest-unreadable",
            ),
            (
                "the ledger write faults",
                lambda: setattr(self.ledger, "write_fault", ConnectionError("PG unreachable")),
                lambda: setattr(self.ledger, "write_fault", None),
                "ledger-unwritable",
            ),
        )
        for name, arrange, repair, reason in rows:
            with self.subTest(name):
                self._install_fresh()
                arrange()

                stderr_text = self._cycle()

                self.assertEqual((self.ledger.rows, self._get_canaries()), ([], {}))
                self.assertEqual(stderr_text.count("WARN:"), 1, stderr_text)
                self.assertIn(
                    f"WARN: A/A harness — A/A not started: {reason} — ", stderr_text
                )
                repair()
                self._cycle()
                self.assertEqual(
                    [row.dedupe_key for row in self.ledger.rows], ["aa-start:after:0"]
                )


class NoOpenAaTest(_AaFixture):
    def test_an_install_holding_an_aa_row_opens_none_whatever_its_state(self) -> None:
        ledger = stub.get_trial_ledger()

        def _close(payload: dict) -> None:
            self._open()
            self.ledger.write(
                ledger.EVENT.AA_RESULT, ledger.ACTOR.AA, payload, dedupe_key="aa-result:1"
            )

        void = {
            "overall": "void",
            "void": {"reason": "foreign-canary-hash", "agent": _ROSTER[0], "text_sha256": None},
        }
        rows = (
            # open → advanced as an open A/A is: the unreadable fingerprint restarts its window
            ("open", self._open, [ledger.EVENT.AA_RESTART], False),
            ("passed", functools.partial(_close, {"overall": "pass"}), [], True),
            ("failed", functools.partial(_close, {"overall": "fail"}), [], True),
            ("void", functools.partial(_close, void), [], True),
        )
        for name, arrange, written, is_silent in rows:
            with self.subTest(name):
                self._install_fresh()
                arrange()
                rows_before = list(self.ledger.rows)
                self._write_manifest(
                    {**_UNSCOPED}
                )  # no scoped entry → unreadable if read

                stderr_text = self._cycle()

                self.assertEqual(self.ledger.rows[: len(rows_before)], rows_before)
                self.assertEqual(
                    [row.event for row in self.ledger.rows[len(rows_before) :]], written
                )
                self.assertEqual(len(self._get_starts()), 1)
                self.assertEqual(stderr_text == "", is_silent, stderr_text)


class AaLedgerFaultTest(_AaFixture):
    def test_a_ledger_fault_is_warned_by_name_and_never_fails_the_cycle(self) -> None:
        self._open()
        self._set_hash("autoagent/daemon_cycle.py", "f" * 64)
        with self.subTest("the open-state read faults"):
            self.ledger.faulted.add(dc.AA.SQL.LATEST_START)
            stderr_text = self._cycle()
            self.assertIn(
                "WARN: A/A harness — open state unreadable: ConnectionError",
                stderr_text,
            )
            self.assertIn("no A/A evaluation this cycle", stderr_text)
            self.assertEqual(self._get_restarts(), [])
            self.ledger.faulted.clear()
        with self.subTest("the restart write faults"):
            self.ledger.write_fault = ConnectionError("PG unreachable")
            stderr_text = self._cycle()
            self.assertIn(
                f"WARN: A/A harness — aa-restart:1:{_CYCLE_DATE} not written: ConnectionError",
                stderr_text,
            )


class SealTest(_AaFixture):
    def test_the_seal_alone_lets_the_stage_reach_no_ledger_and_names_the_read_seam(
        self,
    ) -> None:
        reach = seal_pg_reach(self)
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            dc.run_aa_stage(_CYCLE_DATE)
        self.assertEqual(reach, [])
        self.assertIn("WARN: A/A harness — open state unreadable", stderr.getvalue())
        self._patch("HAS_PG_LOOP_WRITE", True)
        with contextlib.redirect_stderr(io.StringIO()):
            dc.run_aa_stage(_CYCLE_DATE)
        self.assertEqual(reach, ["_pg_connect"])


class AaSandboxDefaultTest(_AaFixture):
    """The stage acts only from a code tree its own rendered config.toml declares as its
    [paths].root; any other tree reads, deletes and writes nothing."""

    def test_only_the_declared_install_reads_deletes_and_writes(self) -> None:
        link = self.scratch / "install-link"
        link.symlink_to(self.root)
        rows = (
            ("the declared install", self.root, self.root, True),
            ("the declared install through a symlinked path", link, self.root, True),
            ("a tree with no rendered config", self.root, None, False),
            ("a tree whose config declares another root", self.root, self.scratch, False),
        )
        for name, install_root, declared, is_acting in rows:
            with self.subTest(name):
                connect = self._run_moved_open_aa(install_root, declared)
                listing = sorted(path.name for path in self.canary_dir.iterdir())
                self.assertEqual(
                    (connect.called, bool(self._get_restarts()), "stray.json" in listing),
                    (is_acting, is_acting, not is_acting),
                )

    def _run_moved_open_aa(self, install_root: Path, declared: Path | None) -> mock.Mock:
        """An open A/A whose fingerprint moved, a stray canary file beside it."""
        self._install()
        if declared is None:
            (self.root / "config.toml").unlink()
        else:
            put_install_config(self.root, declared)
        self._open()
        self._set_hash("autoagent/daemon_cycle.py", "9" * 64)
        self.canary_dir.mkdir(parents=True, exist_ok=True)
        (self.canary_dir / "stray.json").write_text("{}", encoding="utf-8")
        connect = mock.Mock(wraps=self.ledger.connect)
        with (
            mock.patch.object(dc.install_tree, "_INSTALL_ROOT", install_root),
            mock.patch.object(dc.pg_access, "_pg_connect", connect),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            dc.run_aa_stage(_CYCLE_DATE, agents_dir=self.agents_dir)
        return connect


_PROBE = _TEST_DIR / "_aa_unsealed_probe.py"
# the refusal every install-guarded entry names, from a tree no config.toml declares as its own root
_REFUSAL = "declares that tree as its [paths].root"


def _put_code_tree(root: Path) -> Path:
    """A copy of the code the probe loads, rooted at `root` and holding no rendered config.toml;
    the copied probe's path."""
    for pattern in ("autoagent/*.py", "hooks/*.py", "scripts/*.py"):
        for source in _REPO_ROOT.glob(pattern):
            target = root / source.relative_to(_REPO_ROOT)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    for package in ("lib", "daemon_cycle_parts"):
        shutil.copytree(
            _REPO_ROOT / "autoagent" / package,
            root / "autoagent" / package,
            ignore=shutil.ignore_patterns("test", "__pycache__"),
        )
    probe = root / _PROBE.relative_to(_REPO_ROOT)
    probe.parent.mkdir()
    shutil.copy2(_PROBE, probe)
    return probe


class AaUnsealedRunTest(unittest.TestCase):
    """The four install-guarded entries — a writing run_cycle through the CLI, run_aa_stage,
    run_trial_stage and ingest_manifest_log, each refusing first, with or without the PG layer —
    unsealed, in a child running a code tree this test copies, so the tree's install identity is
    the test's, never that of the tree the suite runs from. The child's "live" is a decoy: a temp
    HOME holding the default data root with its canary files and a live MANIFEST log, PGHOST and
    PGPORT on an empty temp socket dir, and neither GA_DATA_ROOT, EPH_SOCKDIR nor the PG-sandbox
    recorder's variables — the decoy reach is libpq's own, never recorded."""

    _INHERITED = (
        "GA_DATA_ROOT", "EPH_SOCKDIR", "EPH_PORT", "PGHOSTADDR", "PGSERVICE", "PGDATABASE",
        "GA_BATS_PG_SANDBOX", "GA_BATS_PG_RECORD",
    )

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home"
        self.data_root = self.home / ".glass-atrium"
        canary_dir = self.data_root / "data" / "learning" / "canary"
        canary_dir.mkdir(parents=True)
        for name in ("glass-atrium-dev-python.json", "stray.json"):
            (canary_dir / name).write_text('{"text": ""}', encoding="utf-8")
        live_log = self.data_root / "logs" / dc.MANIFEST.LOG_NAME
        live_log.parent.mkdir()
        live_log.write_text('{"agent_type": "glass-atrium-dev-python"}\n', encoding="utf-8")
        self.sockdir = Path(tmp.name) / "sock"
        self.sockdir.mkdir()
        self.code_root = Path(tmp.name).resolve() / "code"
        self.probe = _put_code_tree(self.code_root)
        self.env = self._get_env()

    def test_an_unsealed_run_from_a_non_install_tree_reaches_no_socket_under_any_runner(
        self,
    ) -> None:
        before = self._get_data_listing()
        for name, args in self._get_runners():
            with self.subTest(name):
                if args[:2] == ("-m", "pytest") and importlib.util.find_spec("pytest") is None:
                    self.skipTest("pytest not installed for this interpreter")
                run = self._run_probe(args)
                self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
                self.assertEqual(run.stderr.count(_REFUSAL), 4, run.stderr)  # one per entry
                self.assertNotIn(str(self.sockdir), run.stderr)
                self.assertEqual(self._get_data_listing(), before)

    def test_the_child_env_drops_the_pg_sandbox_recorder_variables(self) -> None:
        # a recorder variable reaching the child records the decoy reach as a sandbox refusal
        recorder = {
            "GA_BATS_PG_SANDBOX": str(self.sockdir),
            "GA_BATS_PG_RECORD": str(self.home / "rec.log"),
        }
        with mock.patch.dict(os.environ, recorder):
            env = self._get_env()
        self.assertEqual([key for key in env if key.startswith("GA_BATS_PG_")], [])

    def test_the_decoy_names_a_reach_from_each_entry_once_the_code_tree_is_the_install(
        self,
    ) -> None:
        # instrument check for the test above: an entry that does reach the decoy names its socket
        if importlib.util.find_spec("psycopg") is None:
            self.skipTest("psycopg not installed: the entries make no connect to observe")
        put_install_config(self.code_root, self.code_root)
        for method in (
            "test_run_aa_stage_unsealed",
            "test_run_trial_stage_unsealed",
            "test_ingest_manifest_log_unsealed",
            "test_writing_run_cycle_unsealed",
        ):
            with self.subTest(method):
                run = self._run_probe((str(self.probe), f"AaUnsealedProbe.{method}"))
                self.assertIn(str(self.sockdir), run.stderr)
                self.assertNotIn(_REFUSAL, run.stderr)

    def _get_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in self._INHERITED}
        env.update(
            HOME=str(self.home),
            PGHOST=str(self.sockdir),
            PGPORT="5432",
            PYTHONDONTWRITEBYTECODE="1",
            # the decoy HOME hides the user site-packages: keep this interpreter's own
            PYTHONUSERBASE=site.getuserbase(),
            AA_PROBE_CODE_ROOT=str(self.code_root),
        )
        return env

    def _get_runners(self) -> tuple[tuple[str, tuple[str, ...]], ...]:
        return (
            (
                "unittest discover",
                ("-m", "unittest", "discover", "-s", str(self.probe.parent), "-p", _PROBE.name),
            ),
            ("unittest, one file", (str(self.probe),)),
            (
                "pytest, one file",
                ("-m", "pytest", "-q", "-s", "-p", "no:cacheprovider", str(self.probe)),
            ),
        )

    def _run_probe(self, args: tuple[str, ...]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, *args],
            env=self.env,
            cwd=self.home,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )

    def _get_data_listing(self) -> list[str]:
        return sorted(str(path.relative_to(self.data_root)) for path in self.data_root.rglob("*"))


_ROSTER = ("glass-atrium-dev-python", "glass-atrium-dev-shell")
_START = _NOW - timedelta(days=15)
# frozen rule small enough for a fixture: both roster agents need 4 spawns in the first 14 days
_SMALL_DURATION = {
    "days": 14,
    "extended_days": 28,
    "busiest_agents": 2,
    "minimum_spawns": 4,
}


def _spawn(
    agent_id: str | None, session_id: str | None, day: float, **facts: object
) -> SpawnFacts:
    """A settled spawn `day` days into the window; `overage` rows and a SubagentStop by default."""
    return SpawnFacts(
        agent_id,
        session_id,
        _START + timedelta(days=day),
        int(facts.get("overage", 0)),
        bool(facts.get("stop", True)),
        tuple(facts.get("outcomes", ())),
        tool_use_actual=facts.get("tool_use"),
    )


def _get_arm(salt_id: int, agent_id: str) -> int:
    """sha256 of the decimal salt then the MANIFEST agent_id, mod 2 — the hook's byte form."""
    return int(hashlib.sha256(f"{salt_id}{agent_id}".encode()).hexdigest(), 16) % 2


def _exposed(spawn: SpawnFacts, salt_id: int = 1) -> SpawnFacts:
    """The spawn as the hook records it under `salt_id`: its arm, and delivery on treatment only."""
    arm = _get_arm(salt_id, spawn.agent_id)
    return spawn._replace(
        arm=arm,
        salt_id=salt_id,
        is_delivered=arm == 1,
        is_any_delivered=arm == 1,
        delivered_hash=hashlib.sha256(b"").hexdigest() if arm == 1 else None,
    )


_SPAWNS = SimpleNamespace(
    # overage clustered by session (sessions a, b all events), emit failure spread within sessions
    python=(
        _spawn("p1", "a", 1, overage=1),
        _spawn("p2", "a", 2, overage=1, stop=False),
        _spawn("p3", "b", 3, overage=1),
        _spawn("p4", "b", 4, overage=1, stop=False),
        _spawn("p5", "c", 5),
        _spawn("p6", "c", 6, stop=False),
        _spawn("p7", "d", 7),
        _spawn("p8", "d", 8, stop=False),
    ),
    # no event on either metric → no variance → undefined design effect
    shell=tuple(_spawn(f"s{index}", f"t{index % 2}", index + 1) for index in range(4)),
)
# SUBAGENT_TOOL_BUDGET for rows whose spawns carry tool_use counts
_TOOL_BUDGET = 30
# before the window: a task member the spawn read returns, never counted
_EARLIER_SPAWN = _spawn("p0", "a", -1, overage=1, stop=False)


def _get_expected_python_reading(
    metric_key: str, spawns: tuple[SpawnFacts, ...] = _SPAWNS.python
) -> object:
    """Arm-difference reading of in-window Python spawns under salt 1, clustered by session."""
    is_event = {
        "budget_overage": lambda spawn: (
            spawn.overage_rows > 0 or (spawn.tool_use_actual or 0) >= _TOOL_BUDGET
        ),
        # every outcome a fixture spawn carries is synthesized
        "emit_failure_attribution": lambda spawn: bool(spawn.outcomes),
        "no_subagent_stop": lambda spawn: not spawn.has_subagent_stop,
    }[metric_key]
    clusters: dict[str, list[tuple[int, float]]] = {}
    for spawn in spawns:
        clusters.setdefault(spawn.session_id, []).append(
            (_get_arm(1, spawn.agent_id), float(is_event(spawn)))
        )
    return trial_design.get_arm_design_effect_reading(
        list(clusters.values()), seed=f"1:glass-atrium-dev-python:{metric_key}"
    )


def _arms(control: tuple[int, int], treatment: tuple[int, int]) -> object:
    return dc.TrialArms(dc.ArmCount(*control), dc.ArmCount(*treatment))


class _AaResultFixture(_AaFixture):
    """An A/A opened 15 days before now under the small duration rule, with evidence that passes."""

    def setUp(self) -> None:
        super().setUp()
        # the shell agent's MANIFEST rows carry its bare alias
        self.spawns = {
            "glass-atrium-dev-python": (
                _EARLIER_SPAWN,
                *map(_exposed, _SPAWNS.python),
            ),
            "dev-shell": tuple(map(_exposed, _SPAWNS.shell)),
        }
        # balance tests an agent from 4 spawns here: both fixture agents are tested
        self._patch_balance(minimum_spawns=4)
        self.spawn_reads: list[tuple[list[str], object]] = []
        self._patch("HAS_PG_PATTERN_READ", True)
        self._patch("_pg_read_spawn_facts", self._read_spawns)
        self.ledger.clock = _START
        self._open(_SMALL_DURATION)
        self.ledger.clock = _NOW
        self._add_outcomes(joined=19, unjoined=1)
        self._add_close(_START + timedelta(days=2), lines_read=10, lines_without_row=0)
        self._put_reference(_REFERENCE_BREAK_EVENS)

    def _patch_balance(self, *, minimum_spawns: int) -> None:
        balance = SimpleNamespace(
            **{**vars(dc.AA.BALANCE), "MINIMUM_SPAWNS": minimum_spawns}
        )
        patcher = mock.patch.object(dc.AA, "BALANCE", balance)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _read_spawns(self, agents: list[str], windows: object) -> tuple[None, dict]:
        self.spawn_reads.append((sorted(agents), windows))
        return None, {agent: list(spawns) for agent, spawns in self.spawns.items()}

    def _add_outcomes(self, *, joined: int, unjoined: int) -> None:
        recorded = _START + timedelta(days=3)
        for index in range(joined):
            self.ledger.outcomes.append(
                _Outcome("glass-atrium-dev-python", recorded, f"j{index}", "a")
            )
            self.ledger.manifest_agent_ids.add(f"j{index}")
        for index in range(unjoined):
            self.ledger.outcomes.append(
                _Outcome("dev-shell", recorded, f"u{index}", None)
            )
        # main-session row: outside the roster, never counted
        self.ledger.outcomes.append(_Outcome("orchestrator", recorded, None, None))

    def _add_close(
        self,
        event_ts: datetime,
        *,
        lines_read: int | None,
        lines_without_row: int | None,
        spool: str | None = None,
    ) -> None:
        name = spool or f"manifest.log.{len(self.ledger.closes)}.spool"
        self.ledger.closes.append(_SpoolClose(name, event_ts, lines_read, lines_without_row))

    def _move_window_start(self, start: datetime) -> None:
        event = stub.get_trial_ledger().EVENT.AA_START
        self.ledger.rows = [
            row._replace(recorded_at=start) if row.event == event else row
            for row in self.ledger.rows
        ]

    def _evaluate(self, cycle_date: str = _CYCLE_DATE, ingest: object = None) -> str:
        return self._cycle(
            cycle_date,
            manifest_ingest=ingest,
            agents_dir=self.agents_dir,
        )

    def _get_results(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_RESULT)

    def _get_verdicts(self) -> dict[str, str]:
        (result,) = self._get_results()
        return {
            name: criterion["verdict"]
            for name, criterion in result.payload["criteria"].items()
        }

    def _get_design_effect_rows(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_ARM_DESIGN_EFFECT)

    def _get_instrument_verdicts(self) -> list[_LedgerRow]:
        return self.ledger.get_rows(stub.get_trial_ledger().EVENT.AA_INSTRUMENT_VERDICT)

    def _land_verdict_then_evaluate(
        self, faulted: str, days: int, change: Callable[[], None]
    ) -> None:
        """A cycle `days` into the window with `faulted` writes faulting, `change`, then a cycle a
        day later."""
        self._patch("_get_utc_now", lambda: _START + timedelta(days=days))
        self.ledger.faulted_events = {faulted}
        self._evaluate("2026-10-07")
        self.ledger.faulted_events = set()
        change()
        self._patch("_get_utc_now", lambda: _START + timedelta(days=days + 1))
        self._evaluate("2026-10-08")

    def _get_verdict_windows(self) -> list[tuple[str, str, int]]:
        return [
            (row.dedupe_key, row.payload["verdict"], row.payload["window_days"])
            for row in self._get_instrument_verdicts()
        ]


class AaResultTest(_AaResultFixture):
    def test_the_duration_end_writes_one_result_keyed_on_its_start_and_closes_the_aa(
        self,
    ) -> None:
        self._evaluate("2026-10-07")
        self._evaluate("2026-10-08")

        (result,) = self._get_results()
        self.assertEqual(
            (result.actor, result.dedupe_key), ("daemon-cycle-aa", "aa-result:1")
        )
        self.assertEqual(
            result.payload["window"],
            {
                "start": _START.isoformat(),
                "end": (_START + timedelta(days=14)).isoformat(),
                "days": 14,
            },
        )
        self.assertEqual(
            self._get_verdicts(),
            {
                "join_coverage": "pass",
                "sink": "pass",
                "balance": "pass",
                "delivery": "pass",
                "engine": "pass",
                "design_effect": "pass",
            },
        )
        self.assertEqual(result.payload["overall"], "pass")
        self.assertEqual(result.payload["criteria"]["engine"]["looks"], 4)
        # the A/A evidence, then the power check's history for the recomputed break-evens
        self.assertEqual(len(self.spawn_reads), 2)

    def test_the_result_writes_one_arm_difference_row_per_agent_and_metric_key_for_the_power_readers(
        self,
    ) -> None:
        agent = "glass-atrium-dev-python"
        # p5 (session c) records no overage row but reaches the budget on tool_use alone;
        # p3 and p5 carry a synthesized outcome, the emit-failure primary's leg
        synthesized = ({"attribution_source": "completion-synthesized"},)
        python = tuple(
            spawn._replace(
                tool_use_actual=_TOOL_BUDGET if spawn.agent_id == "p5" else spawn.tool_use_actual,
                outcomes=synthesized if spawn.agent_id in {"p3", "p5"} else (),
            )
            for spawn in _SPAWNS.python
        )
        self.spawns[agent] = (_EARLIER_SPAWN, *map(_exposed, python))
        # row key → the power read's key: the primary's row is named for its definition
        power_keys = {
            "budget_overage": "budget_overage",
            "emit_failure_attribution": "emit_failure",
            "no_subagent_stop": "no_subagent_stop",
        }
        expected = {key: _get_expected_python_reading(key, python) for key in power_keys}

        with mock.patch.dict(os.environ, {"SUBAGENT_TOOL_BUDGET": str(_TOOL_BUDGET)}):
            self._evaluate()

        rows = self._get_design_effect_rows()
        self.assertEqual(
            [(row.agent, row.actor, row.payload, row.dedupe_key) for row in rows],
            [
                (
                    agent,
                    "daemon-cycle-aa",
                    {"metric_key": key, **reading._asdict()},
                    f"aa-arm-design-effect:1:{agent}:{key}",
                )
                for key, reading in expected.items()
            ],
        )
        self.assertEqual(
            dc._get_design_effects([(row.agent, row.payload, 1) for row in rows]),
            (
                {
                    (agent, power_keys[key]): max(reading.value, 1.0)
                    for key, reading in expected.items()
                },
                frozenset(),
                {(agent, power_keys[key]): 1 for key in expected},
            ),
        )
        (result,) = self._get_results()
        self.assertEqual(
            result.payload["criteria"]["design_effect"]["undefined"],
            ["glass-atrium-dev-shell"],
        )

    def test_the_result_records_the_instrument_verdict_once_with_both_break_evens(
        self,
    ) -> None:
        agent = "glass-atrium-dev-python"
        reading = _get_expected_python_reading("budget_overage")

        self._evaluate("2026-10-07")
        self._evaluate("2026-10-08")

        (row,) = self._get_instrument_verdicts()
        self.assertEqual(
            (row.agent, row.actor, row.dedupe_key),
            (None, "daemon-cycle-aa", "aa-instrument-verdict:1"),
        )
        reference = _REFERENCE_BREAK_EVENS[agent]
        # the fixture history carries no provenance start → no recomputed break-even
        self.assertEqual(
            row.payload,
            {
                "start_id": 1,
                "metric_key": "budget_overage",
                "window_days": 14,
                "readings": {"recomputed": "undecided", "reference": "undecided"},
                # the reference break-even is at or below 1 → named, never read
                "excluded": {"recomputed": [], "reference": [agent]},
                "verdict": "relay",
                "agents": {
                    agent: {
                        **reading._asdict(),
                        "break_even": {"recomputed": None, "reference": reference},
                    }
                },
            },
        )
        self.assertLess(row.id, self._get_results()[0].id)

    def test_the_instrument_verdict_reads_its_metric_under_whatever_row_key_names_it(
        self,
    ) -> None:
        row_keys = dict(dc.DESIGN_EFFECT_ROW_KEYS, budget_overage="budget_overage_per_spawn")
        self._patch("DESIGN_EFFECT_ROW_KEYS", row_keys)

        self._evaluate("2026-10-07")
        self._evaluate("2026-10-08")

        (row,) = self._get_instrument_verdicts()
        self.assertEqual(set(row.payload["agents"]), {"glass-atrium-dev-python"})

    def test_the_evidence_reads_cover_the_roster_with_its_aliases_from_the_window_start(
        self,
    ) -> None:
        self._evaluate()

        (agents, windows), _ = self.spawn_reads
        self.assertTrue(set(_ROSTER) | {"dev-python", "dev-shell"} <= set(agents))
        self.assertEqual(windows.start.baseline, _START)
        (result,) = self._get_results()
        self.assertEqual(
            {
                key: result.payload["criteria"]["join_coverage"][key]
                for key in ("outcomes", "joined")
            },
            {"outcomes": 20, "joined": 19},
        )

    def test_no_result_before_the_duration_ends(self) -> None:
        self._install()
        self.ledger.clock = _NOW - timedelta(days=13)
        self._open(_SMALL_DURATION)

        self._evaluate()

        self.assertEqual(self._get_results(), [])
        self.assertEqual(self.spawn_reads, [])

    def test_a_restart_restarts_the_window_the_duration_runs_from(self) -> None:
        self.ledger.clock = _START + timedelta(days=10)
        self.ledger.write(
            stub.get_trial_ledger().EVENT.AA_RESTART,
            stub.get_trial_ledger().ACTOR.AA,
            {"start_id": 1, "reason": "fingerprint-changed", "fingerprint": _SCOPED},
            dedupe_key="aa-restart:1:2026-10-02",
        )

        self._evaluate()

        self.assertEqual(self._get_results(), [])

    def test_a_short_busiest_agent_at_day_14_extends_the_window_to_its_longer_duration(
        self,
    ) -> None:
        self.spawns["dev-shell"] = _SPAWNS.shell[:3]

        self._evaluate("2026-10-07")
        self.assertEqual(self._get_results(), [])
        self._patch("_get_utc_now", lambda: _START + timedelta(days=29))
        self._evaluate("2026-10-21")

        (result,) = self._get_results()
        self.assertEqual(result.payload["window"]["days"], 28)

    def test_a_straddle_at_the_duration_end_extends_the_window_once_and_keeps_the_aa_open(
        self,
    ) -> None:
        agent = "glass-atrium-dev-python"
        reading = _get_expected_python_reading("budget_overage")
        self.assertLess(max(reading.lower, 1.0), reading.upper)
        # above 1 and inside the interval → both readings straddle
        straddled = {agent: (max(reading.lower, 1.0) + reading.upper) / 2}
        self._patch("_read_recomputed_break_evens", lambda agents, now: straddled)
        self._put_reference(straddled)
        self._evaluate("2026-10-07")
        self._evaluate("2026-10-08")
        self.assertEqual((self._get_results(), self._get_design_effect_rows()), ([], []))
        (extension,) = self._get_instrument_verdicts()
        self.assertEqual(
            (
                extension.dedupe_key,
                extension.payload["verdict"],
                extension.payload["window_days"],
            ),
            ("aa-instrument-verdict:1:extend:1", "extend", 14),
        )
        self._patch("_get_utc_now", lambda: _START + timedelta(days=29))
        self._evaluate("2026-10-21")

        (result,) = self._get_results()
        self.assertEqual(result.payload["window"]["days"], 28)
        final = self._get_instrument_verdicts()[-1]
        self.assertEqual(
            (final.dedupe_key, final.payload["window_days"], final.payload["verdict"]),
            ("aa-instrument-verdict:1", 28, "relay"),
        )


    def test_a_landed_verdict_is_read_back_instead_of_deciding_an_extension_at_a_later_cycle(
        self,
    ) -> None:
        agent = "glass-atrium-dev-python"
        reading = _get_expected_python_reading("budget_overage")
        # inside the interval and above 1 → both readings straddle
        straddled = {agent: (max(reading.lower, 1.0) + reading.upper) / 2}
        event = stub.get_trial_ledger().EVENT
        rows = (
            ("the aa-result write faults", event.AA_RESULT),
            ("a design-effect write faults", event.AA_ARM_DESIGN_EFFECT),
        )
        for name, faulted in rows:
            with self.subTest(name):
                self.setUp()
                # above the interval → both readings hold R1 at the duration end
                break_evens = {agent: reading.upper + 1}
                self._patch(
                    "_read_recomputed_break_evens",
                    lambda agents, now, values=break_evens: values,
                )
                self._put_reference(break_evens)

                def _straddle(values: dict[str, float] = break_evens) -> None:
                    values.update(straddled)
                    self._put_reference(values)

                self._land_verdict_then_evaluate(faulted, 15, _straddle)

                self.assertEqual(
                    self._get_verdict_windows(), [("aa-instrument-verdict:1", "r1-holds", 14)]
                )
                (result,) = self._get_results()
                self.assertEqual(result.payload["window"]["days"], 14)

    def test_a_landed_verdict_holds_the_window_at_its_days_when_late_spawns_would_shorten_it(
        self,
    ) -> None:
        self.spawns["dev-shell"] = tuple(map(_exposed, _SPAWNS.shell[:3]))
        # a spawn started before day 14, ingested after the 28-day verdict landed
        late = {"dev-shell": tuple(map(_exposed, _SPAWNS.shell))}

        self._land_verdict_then_evaluate(
            stub.get_trial_ledger().EVENT.AA_RESULT,
            29,
            functools.partial(self.spawns.update, late),
        )

        self.assertEqual(self._get_verdict_windows(), [("aa-instrument-verdict:1", "relay", 28)])
        (result,) = self._get_results()
        self.assertEqual(result.payload["window"]["days"], 28)

# the power check's history at the A/A's now: provenance 60 days before D, floor-half baseline
# 20 events / 200 spawns, then only reference-half non-events in the 28 days before D
_HISTORY = SimpleNamespace(
    WINDOWS=dc.get_pair_windows(_NOW),
    BASELINE=SimpleNamespace(SPAWNS=200, EVENTS=20),
)
_HISTORY.PROVENANCE_START = _HISTORY.WINDOWS.end - timedelta(days=60)
# bound at design effect 1, from the trial_design reference module, not the code under test
_HISTORY.REQUIRED_UNITS = trial_design.get_required_units(
    trial_design.get_trial_sample_size(_HISTORY.BASELINE.EVENTS / _HISTORY.BASELINE.SPAWNS),
    design_effect=1.0,
)


def _get_history_spawns(
    count: int, first: datetime, step: timedelta, *, is_floor: bool, events: int = 0
) -> list[SpawnFacts]:
    """`count` settled spawns of one sha256 half, one session each; the first `events` overrun."""
    agent_ids = (
        agent_id
        for agent_id in (f"h{index:07x}" for index in itertools.count())
        if is_floor_half(agent_id) is is_floor
    )
    return [
        SpawnFacts(
            agent_id, f"session-{agent_id}", first + step * index, int(index < events), True, ()
        )
        for index, agent_id in zip(range(count), agent_ids, strict=False)
    ]


def _get_break_even_history(units: int) -> list[SpawnFacts]:
    """Baseline hourly from D - 40 d, ending before D - 28 d → no unit; `units` by the minute
    from D - 28 d."""
    end = _HISTORY.WINDOWS.end
    baseline = _get_history_spawns(
        _HISTORY.BASELINE.SPAWNS,
        end - timedelta(days=40),
        timedelta(hours=1),
        is_floor=True,
        events=_HISTORY.BASELINE.EVENTS,
    )
    return [
        *baseline,
        *_get_history_spawns(units, end - timedelta(days=28), timedelta(minutes=1), is_floor=False),
    ]


class AaRecomputedBreakEvenTest(_AaResultFixture):
    """The verdict's recomputed break-even is the power check's projection over its bound at
    design effect 1, on the history the power check reads at the A/A's now."""

    def setUp(self) -> None:
        super().setUp()
        agent = "glass-atrium-dev-python"
        self.reading = _get_expected_python_reading("budget_overage")
        # 28-day units whose break-even lies above the interval → the recomputed reading holds R1
        units = math.ceil(
            (self.reading.upper + 1) * _HISTORY.REQUIRED_UNITS * 28 / trial_design.HORIZON_DAYS
        )
        self.break_even = trial_design.get_projected_units(units / 28) / _HISTORY.REQUIRED_UNITS
        history = (_HISTORY.PROVENANCE_START, {agent: _get_break_even_history(units)})
        evidence_read = self._read_spawns
        self._patch(
            "_pg_read_spawn_facts",
            lambda agents, windows: (
                history if windows == _HISTORY.WINDOWS else evidence_read(agents, windows)
            ),
        )

    def _get_verdict_payload(self, reference: float) -> dict:
        agent = "glass-atrium-dev-python"
        self._put_reference({agent: reference})
        self._evaluate()
        (row,) = self._get_instrument_verdicts()
        return row.payload

    def test_a_reference_equal_to_the_recomputed_break_even_gives_both_readings_and_the_verdict(
        self,
    ) -> None:
        payload = self._get_verdict_payload(self.break_even)

        break_even = payload["agents"]["glass-atrium-dev-python"]["break_even"]
        self.assertAlmostEqual(break_even["recomputed"], self.break_even, places=9)
        self.assertEqual(
            (payload["readings"], payload["verdict"]),
            ({"recomputed": "r1-holds", "reference": "r1-holds"}, "r1-holds"),
        )

    def test_a_reference_disagreeing_with_the_recomputed_break_even_relays_to_the_owner(
        self,
    ) -> None:
        # the reference at the interval's upper bound, above 1 → the reference reading straddles
        self.assertLess(1.0, self.reading.upper)
        payload = self._get_verdict_payload(self.reading.upper)

        self.assertEqual(
            (payload["readings"], payload["verdict"]),
            ({"recomputed": "r1-holds", "reference": "straddle"}, "relay"),
        )

    def test_a_missing_reference_file_decides_the_verdict_on_the_recomputed_break_even_alone(
        self,
    ) -> None:
        self.reference_path.unlink()

        stderr_text = self._evaluate()

        (row,) = self._get_instrument_verdicts()
        payload = row.payload
        self.assertEqual(
            (payload["readings"], payload["excluded"]["reference"], payload["verdict"]),
            ({"recomputed": "r1-holds", "reference": None}, None, "r1-holds"),
        )
        agent = payload["agents"]["glass-atrium-dev-python"]
        self.assertIsNone(agent["break_even"]["reference"])
        notes = [line for line in stderr_text.splitlines() if str(self.reference_path) in line]
        self.assertEqual(len(notes), 1, stderr_text)
        self.assertIn("INFO:", notes[0])

    def test_a_malformed_reference_file_warns_once_and_decides_on_the_recomputed_break_even_alone(
        self,
    ) -> None:
        rows = (
            ("not JSON", "{"),
            ("JSON but not an object", "[0.5]"),
            ("a non-number value", '{"glass-atrium-dev-python": "0.5"}'),
            (
                "an integer past the float range",
                '{"glass-atrium-dev-python": 1' + "0" * 400 + "}",
            ),
            ("a bool value", '{"glass-atrium-dev-python": true}'),
            ("a non-finite value", '{"glass-atrium-dev-python": Infinity}'),
        )
        for name, body in rows:
            with self.subTest(name):
                self.setUp()
                self._put_reference(body)

                stderr_text = self._evaluate()

                (row,) = self._get_instrument_verdicts()
                self.assertEqual(
                    (row.payload["readings"]["reference"], row.payload["verdict"]),
                    (None, "r1-holds"),
                )
                notes = [
                    line for line in stderr_text.splitlines() if str(self.reference_path) in line
                ]
                self.assertEqual(len(notes), 1, stderr_text)
                self.assertIn("WARN:", notes[0])


class AaResultFailTest(_AaResultFixture):
    def test_each_failing_criterion_fails_the_result(self) -> None:
        def _lose_a_line_in_the_window() -> None:
            self._add_close(_START + timedelta(days=5), lines_read=10, lines_without_row=1)

        def _close_before_the_count_columns() -> None:
            self._add_close(_START + timedelta(days=6), lines_read=None, lines_without_row=None)

        def _remove_every_event() -> None:
            self.spawns["glass-atrium-dev-python"] = tuple(
                _exposed(_spawn(f"q{index}", f"r{index % 3}", index + 1))
                for index in range(6)
            )

        def _put_every_shell_spawn_in_treatment() -> None:
            # the Python agent keeps both arms, so its arm-difference design effect stays defined;
            # every shell spawn an overage → the pooled treatment rate stays at control's 3/4
            treated = [
                f"t{index}" for index in range(100) if _get_arm(1, f"t{index}") == 1
            ][:8]
            self.spawns["dev-shell"] = tuple(
                _exposed(_spawn(agent_id, f"t{index % 2}", index + 1, overage=1))
                for index, agent_id in enumerate(treated)
            )

        def _set_python_delivery(arm: int, is_delivered: bool) -> None:
            spawns = list(self.spawns["glass-atrium-dev-python"])
            index = next(
                index for index, spawn in enumerate(spawns) if spawn.arm == arm
            )
            spawns[index] = spawns[index]._replace(
                is_delivered=is_delivered, is_any_delivered=is_delivered
            )
            self.spawns["glass-atrium-dev-python"] = tuple(spawns)

        lost_now = dc.ManifestIngest(
            "ok", [dc.ManifestSpoolClose("manifest.log.spool", 4, 3)]
        )
        rows = (
            (
                "an agent's arm split fails the sample-ratio test",
                _put_every_shell_spawn_in_treatment,
                None,
                "balance",
            ),
            (
                "a treatment spawn missed its delivery",
                lambda: _set_python_delivery(1, False),
                None,
                "delivery",
            ),
            (
                "a control spawn received the canary",
                lambda: _set_python_delivery(0, True),
                None,
                "delivery",
            ),
            (
                "join coverage below 95%",
                lambda: self._add_outcomes(joined=0, unjoined=2),
                None,
                "join_coverage",
            ),
            (
                "no roster outcome in the window",
                lambda: self.ledger.outcomes.clear(),
                None,
                "join_coverage",
            ),
            ("a window close lost a line", _lose_a_line_in_the_window, None, "sink"),
            (
                "a window close recorded before the count columns",
                _close_before_the_count_columns,
                None,
                "sink",
            ),
            ("this cycle's close lost a line", lambda: None, lost_now, "sink"),
            (
                "no agent's design effect is defined",
                _remove_every_event,
                None,
                "design_effect",
            ),
        )
        for name, arrange, ingest, criterion in rows:
            with self.subTest(name):
                self.setUp()
                arrange()

                self._evaluate(ingest=ingest)

                verdicts = self._get_verdicts()
                self.assertEqual(verdicts[criterion], "fail")
                self.assertEqual(
                    [key for key, verdict in verdicts.items() if verdict == "fail"],
                    [criterion],
                )
                self.assertEqual(self._get_results()[0].payload["overall"], "fail")


class AaArmsResultTest(_AaResultFixture):
    def test_a_hook_arm_differing_from_the_recomputed_arm_is_recorded_in_the_result(
        self,
    ) -> None:
        spawns = list(self.spawns["dev-shell"])
        spawns[0] = spawns[0]._replace(arm=1 - spawns[0].arm)
        self.spawns["dev-shell"] = tuple(spawns)

        self._evaluate()

        (result,) = self._get_results()
        delivery = result.payload["criteria"]["delivery"]
        self.assertEqual(delivery["arm_mismatches"], {"glass-atrium-dev-shell": 1})
        self.assertEqual(delivery["verdict"], "pass")

    def test_the_arms_are_recomputed_from_the_newest_window_row_id_as_the_salt(
        self,
    ) -> None:
        self._install()
        self.ledger.clock = _START - timedelta(days=1)
        self._open(_SMALL_DURATION)
        self.ledger.clock = _START
        self.ledger.write(
            stub.get_trial_ledger().EVENT.AA_RESTART,
            stub.get_trial_ledger().ACTOR.AA,
            {"start_id": 1, "reason": "fingerprint-changed", "fingerprint": _SCOPED},
            dedupe_key="aa-restart:1:2026-09-22",
        )
        self.ledger.clock = _NOW
        self._add_outcomes(joined=19, unjoined=1)
        self.spawns = {
            "glass-atrium-dev-python": tuple(
                _exposed(spawn, salt_id=2) for spawn in _SPAWNS.python
            ),
            "dev-shell": tuple(_exposed(spawn, salt_id=2) for spawn in _SPAWNS.shell),
        }

        self._evaluate()

        (result,) = self._get_results()
        delivery = result.payload["criteria"]["delivery"]
        self.assertEqual(
            (delivery["verdict"], delivery["arm_mismatches"]), ("pass", {})
        )


class AaSinkTest(_AaResultFixture):
    def _get_sink(self) -> dict:
        (result,) = self._get_results()
        return result.payload["criteria"]["sink"]

    def test_the_sink_counts_each_close_recorded_from_the_window_start_once(self) -> None:
        now_close = dc.ManifestSpoolClose("manifest.log.now.spool", 4, 3)
        rows = (
            (
                "a close recorded before the window start is not read",
                lambda: self._add_close(
                    _START - timedelta(seconds=1), lines_read=10, lines_without_row=10
                ),
                None,
                ("pass", 1, 0),
            ),
            (
                "a close recorded at the window start is read",
                lambda: self._add_close(_START, lines_read=10, lines_without_row=1),
                None,
                ("fail", 2, 1),
            ),
            (
                "two writing cycles on one UTC date keep both closes",
                lambda: [
                    self._add_close(
                        _START + timedelta(days=3, hours=hour),
                        lines_read=10,
                        lines_without_row=1,
                    )
                    for hour in (1, 2)
                ],
                None,
                ("fail", 3, 2),
            ),
            (
                "this cycle's close counts once beside its own row",
                lambda: self._add_close(
                    _NOW, lines_read=4, lines_without_row=1, spool=now_close.spool
                ),
                dc.ManifestIngest("ok", [now_close]),
                ("fail", 2, 1),
            ),
        )
        for name, arrange, ingest, expected in rows:
            with self.subTest(name):
                self.setUp()
                arrange()

                self._evaluate(ingest=ingest)

                sink = self._get_sink()
                self.assertEqual(
                    (sink["verdict"], sink["spools"], sink["lines_lost"]), expected
                )

    def test_a_close_without_its_counts_fails_the_sink_by_name_not_as_zero_lost(
        self,
    ) -> None:
        self._add_close(
            _START + timedelta(days=4),
            lines_read=None,
            lines_without_row=None,
            spool="manifest.log.pre-column.spool",
        )

        self._evaluate()

        sink = self._get_sink()
        self.assertEqual(
            (sink["verdict"], sink["lines_lost"], sink["uncounted_closes"]),
            ("fail", 0, ["manifest.log.pre-column.spool"]),
        )

    def test_a_schema_without_the_count_columns_fails_the_sink_with_a_named_warn(
        self,
    ) -> None:
        self.ledger.is_count_absent = True

        stderr_text = self._evaluate()

        sink = self._get_sink()
        self.assertEqual(sink["verdict"], "fail")
        self.assertIs(sink["count_columns_absent"], True)
        self.assertIn(
            "WARN: A/A harness — sink: core.autoagent_loop_events has no lines_read / "
            "lines_without_row (apply migration 20261010000000_add_loop_event_spool_close_counts)",
            stderr_text,
        )


class AaOutageTest(_AaResultFixture):
    def test_an_unreadable_evidence_source_warns_by_name_and_writes_nothing(
        self,
    ) -> None:
        def _refuse_spawn_read(*args: object) -> None:
            raise ConnectionError("PG unreachable")

        rows = (
            (
                "the join read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.JOIN_COVERAGE),
                "evidence unreadable: ConnectionError",
            ),
            (
                "the spool-close read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.SPOOL_CLOSES),
                "evidence unreadable: ConnectionError",
            ),
            (
                "the spawn read faults",
                lambda: self._patch("_pg_read_spawn_facts", _refuse_spawn_read),
                "evidence unreadable: ConnectionError",
            ),
            (
                "the pattern reads did not import",
                lambda: self._patch("HAS_PG_PATTERN_READ", False),
                "evidence unreadable: AaEvidenceUnreadable: PG pattern reads",
            ),
        )
        for name, arrange, cause in rows:
            with self.subTest(name):
                self.setUp()
                arrange()
                rows_before = list(self.ledger.rows)

                stderr_text = self._evaluate()

                self.assertIn(f"WARN: A/A harness — A/A 1 {cause}", stderr_text)
                self.assertIn("no A/A evaluation this cycle", stderr_text)
                self.assertEqual(self.ledger.rows, rows_before)

    def test_a_design_effect_write_fault_defers_the_result_to_a_later_cycle(
        self,
    ) -> None:
        self.ledger.faulted_events = {stub.get_trial_ledger().EVENT.AA_ARM_DESIGN_EFFECT}

        stderr_text = self._evaluate("2026-10-07")
        self.ledger.faulted_events = set()
        self._evaluate("2026-10-08")

        self.assertIn(
            "WARN: A/A harness — aa-arm-design-effect:1:glass-atrium-dev-python:budget_overage"
            " not written",
            stderr_text,
        )
        self.assertIn("aa-result deferred to a later cycle", stderr_text)
        self.assertEqual(len(self._get_results()), 1)
        self.assertEqual(len(self._get_design_effect_rows()), 2)
        self.assertEqual(len(self._get_instrument_verdicts()), 1)

    def test_an_unreadable_break_even_history_defers_the_verdict_and_the_result(
        self,
    ) -> None:
        reads = iter((self._read_spawns, _fail_spawn_read))
        self._patch("_pg_read_spawn_facts", lambda *args: next(reads)(*args))

        stderr_text = self._evaluate()

        self.assertIn("break-even history unreadable: ConnectionError", stderr_text)
        self.assertIn("aa-result deferred to a later cycle", stderr_text)
        self.assertEqual((self._get_instrument_verdicts(), self._get_results()), ([], []))


class CycleWiringTest(_AaResultFixture):
    """run_cycle runs the stage on a writing cycle, fed this cycle's MANIFEST ingest and its
    agents_dir; no-write mode (--dry-run → skip_loop_emit) writes no ledger row."""

    def setUp(self) -> None:
        super().setUp()
        env = mock.patch.dict(
            os.environ,
            {
                "GA_DATA_ROOT": str(self.scratch),
                "AUTOAGENT_REPORTS_DIR": str(self.scratch / "reports"),
            },
        )
        env.start()
        self.addCleanup(env.stop)

        def _refuse(*args: object, **kwargs: object) -> None:
            raise ConnectionRefusedError("corpus audit: no database in this test")

        self._patch("_pg_read_pending_patterns", list)
        self._patch("_pg_write_corpus_audit", _refuse)
        self._patch("_pg_write_loop_event", lambda *args, **kwargs: True)

    def _run_cycle(self, *, skip_loop_emit: bool) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            dc.run_cycle(
                log_path=self.scratch / "learning-log.md",
                agents_dir=self.agents_dir,
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=skip_loop_emit,
            )
        self.assertEqual(self.pg_reach, [])

    def test_a_dry_run_cycle_writes_no_aa_row(self) -> None:
        rows = (
            (
                "an open A/A on a moved fingerprint",
                lambda: self._set_hash("autoagent/daemon_cycle.py", "f" * 64),
            ),
            ("no aa-start row", lambda: self.ledger.rows.clear()),
        )
        for name, arrange in rows:
            with self.subTest(name):
                arrange()
                rows_before = list(self.ledger.rows)

                self._run_cycle(skip_loop_emit=True)

                self.assertEqual(self.ledger.rows, rows_before)

    def test_a_writing_cycle_restarts_the_open_aa_on_a_moved_fingerprint(self) -> None:
        self._set_hash("autoagent/daemon_cycle.py", "f" * 64)

        self._run_cycle(skip_loop_emit=False)

        self.assertEqual(
            [row.payload["reason"] for row in self._get_restarts()],
            ["fingerprint-changed"],
        )

    def test_a_writing_cycle_judges_the_ended_aa_on_its_own_manifest_closes_and_agents_dir_roster(
        self,
    ) -> None:
        lost_now = dc.ManifestIngest(
            "ok", [dc.ManifestSpoolClose("manifest.log.spool", 4, 3)]
        )
        self._patch("ingest_manifest_log", lambda *args, **kwargs: lost_now)

        self._run_cycle(skip_loop_emit=False)

        (result,) = self._get_results()
        sink = result.payload["criteria"]["sink"]
        self.assertEqual((sink["verdict"], sink["lines_lost"]), ("fail", 1))
        (names, _), _ = self.spawn_reads
        self.assertEqual(names, dc._get_roster_names(frozenset(_ROSTER)))

    def _run_reported_cycle(self, *, skip_loop_emit: bool) -> tuple[dc.CycleReport, list[str]]:
        """(the cycle's report, its A/A state lines on stderr)."""
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            report = dc.run_cycle(
                log_path=self.scratch / "learning-log.md",
                agents_dir=self.agents_dir,
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=skip_loop_emit,
            )
        self.assertEqual(self.pg_reach, [])
        # the fake answers the A/A's statements only: the other stages' reads are refused here
        self.assertNotIn(dc.AA.SQL.STANDING, self.ledger.refused)
        return report, [line for line in stderr.getvalue().splitlines() if "A/A state — " in line]

    def test_a_writing_cycle_reports_the_restart_it_landed_in_its_report_and_on_one_line(
        self,
    ) -> None:
        self._set_hash("autoagent/daemon_cycle.py", "f" * 64)

        report, lines = self._run_reported_cycle(skip_loop_emit=False)

        state = json.loads(dc.render_report_json(report))["aa_state"]
        self.assertEqual(
            {
                name: state[name]
                for name in (
                    "state",
                    "start_id",
                    "window_start",
                    "restart_reason",
                    "restarted_on",
                    "is_restarted_this_cycle",
                )
            },
            {
                "state": "open",
                "start_id": 1,
                # the restart row opened the window: the ledger records it at the cycle's clock
                "window_start": _NOW.isoformat(),
                "restart_reason": "fingerprint-changed",
                "restarted_on": report.cycle_date,
                "is_restarted_this_cycle": True,
            },
        )
        (line,) = lines
        self.assertRegex(
            line,
            r"^\[daemon-cycle\] INFO: A/A state — open \(A/A 1\): window from "
            + re.escape(_NOW.isoformat())
            + r"; .*; restarted this cycle: fingerprint-changed$",
        )

    def test_a_writing_cycle_reports_the_result_its_stage_landed(self) -> None:
        report, lines = self._run_reported_cycle(skip_loop_emit=False)

        (result,) = self._get_results()
        self.assertEqual(result.payload["overall"], "pass")
        self.assertEqual(report.aa_state["state"], "passed")
        self.assertEqual(lines, ["[daemon-cycle] INFO: A/A state — passed (A/A 1)"])

    def test_a_dry_run_cycle_reads_no_aa_state_and_reports_none(self) -> None:
        report, lines = self._run_reported_cycle(skip_loop_emit=True)

        self.assertIsNone(report.aa_state)
        self.assertIsNone(json.loads(dc.render_report_json(report))["aa_state"])
        self.assertEqual(lines, [])


# every field of the reported A/A state at its default: a test row names only what it sets
_NO_PROGRESS = {
    "state": None,
    "reason": None,
    "start_id": None,
    "window_start": None,
    "duration_rule": None,
    "days": None,
    "earliest_finish": None,
    "restart_reason": None,
    "restarted_on": None,
    "is_restarted_this_cycle": False,
}


class AaProgressTest(_AaResultFixture):
    """The A/A's state as a cycle reports it: read off the ledger by the stage's own rules, the
    restart rule's row and the frozen 14 or 28 day length included; an unread ledger is `unknown`
    with its reason, never `none`."""

    def _read(self, cycle_date: str = _CYCLE_DATE):
        progress = dc.read_aa_progress(cycle_date, self.agents_dir)
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.ledger.refused, [])
        return progress

    def _get_line(self, progress) -> str:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            dc.log_aa_progress(progress)
        return stderr.getvalue()

    def _write(self, event: str, payload: dict, dedupe_key: str) -> None:
        self.ledger.write(event, stub.get_trial_ledger().ACTOR.AA, payload, dedupe_key=dedupe_key)

    def test_a_ledger_without_an_aa_start_row_reads_none(self) -> None:
        self.ledger.rows.clear()

        progress = self._read()

        self.assertEqual(progress._asdict(), {**_NO_PROGRESS, "state": "none"})
        self.assertEqual(
            self._get_line(progress),
            "[daemon-cycle] INFO: A/A state — none: the trial ledger holds no aa-start row\n",
        )

    def test_an_open_window_reports_the_days_the_stage_s_rule_gives_and_the_earliest_finish(
        self,
    ) -> None:
        rows = (
            # name, days into the window, the shell agent's spawns, days, basis, days left
            ("both agents at the minimum, 5 days in", 5, 4, 14, "spawn-counts-so-far", 9),
            ("one agent short of the minimum, 5 days in", 5, 3, 28, "spawn-counts-so-far", 23),
            ("both agents at the minimum when the 14 days ended", 15, 4, 14, "spawn-counts", 0),
            ("one agent short when the 14 days ended", 15, 3, 28, "spawn-counts", 13),
        )
        for name, elapsed, shell_spawns, days, basis, days_left in rows:
            with self.subTest(name):
                self._patch("_get_utc_now", lambda elapsed=elapsed: _START + timedelta(days=elapsed))
                self.spawns["dev-shell"] = tuple(map(_exposed, _SPAWNS.shell[:shell_spawns]))

                progress = self._read()

                self.assertEqual(
                    progress._asdict(),
                    {
                        **_NO_PROGRESS,
                        "state": "open",
                        "start_id": 1,
                        "window_start": _START.isoformat(),
                        "duration_rule": _SMALL_DURATION,
                        "days": {"needed": days, "basis": basis, "left": days_left},
                        "earliest_finish": (_START + timedelta(days=days)).isoformat(),
                    },
                )

    def test_a_window_the_stage_left_open_past_its_finish_reads_due_with_no_result(self) -> None:
        finish = _START + timedelta(days=14)
        self.ledger.faulted_events = {stub.get_trial_ledger().EVENT.AA_INSTRUMENT_VERDICT}
        due = f"due since {finish.isoformat()}, result not landed"
        rows = (
            # name, the cycle's clock, the line's level, its finish clause
            (
                "an hour before the finish",
                finish - timedelta(hours=1),
                "INFO",
                f"earliest finish {finish.isoformat()} if nothing restarts the window, "
                "1 day(s) left",
            ),
            ("at the finish", finish, "WARN", due),
            ("a day past the finish", finish + timedelta(days=1), "WARN", due),
        )
        for name, now, level, clause in rows:
            with self.subTest(name):
                self._patch("_get_utc_now", lambda now=now: now)
                self._evaluate()

                progress = self._read()

                self.assertEqual(progress.state, "open")
                line = self._get_line(progress)
                self.assertTrue(line.startswith(f"[daemon-cycle] {level}: A/A state — open"), line)
                self.assertIn(f"), {clause}; no restart since its start\n", line)

    def test_an_extended_window_and_a_landed_verdict_give_their_days_without_a_spawn_read(
        self,
    ) -> None:
        rows = (
            ("aa-instrument-verdict:1:extend:1", {"verdict": "extend", "window_days": 14}, "extension"),
            ("aa-instrument-verdict:1", {"verdict": "r1-holds", "window_days": 28}, "landed-verdict"),
        )
        for dedupe_key, payload, basis in rows:
            with self.subTest(basis):
                self.ledger.rows = self.ledger.rows[:1]
                self._write("aa-instrument-verdict", payload, dedupe_key)

                progress = self._read()

                self.assertEqual(
                    (
                        progress.days["needed"],
                        progress.days["basis"],
                        progress.earliest_finish,
                    ),
                    (28, basis, (_START + timedelta(days=28)).isoformat()),
                )
                self.assertEqual(self.spawn_reads, [])

    def test_a_restart_moves_the_window_and_its_finish_and_names_its_reason_and_cycle_date(
        self,
    ) -> None:
        restarted_at = _NOW - timedelta(days=2)
        self.ledger.clock = restarted_at
        restart = {"start_id": 1, "reason": "fingerprint-changed", "fingerprint": {"a": "2"}}
        self._write("aa-restart", restart, "aa-restart:1:2026-10-05")

        progress = self._read()

        self.assertEqual(
            progress._asdict(),
            {
                "state": "open",
                "reason": None,
                "start_id": 1,
                "window_start": restarted_at.isoformat(),
                "duration_rule": _SMALL_DURATION,
                # no roster spawn started in the 2 days of the new window
                "days": {"needed": 28, "basis": "spawn-counts-so-far", "left": 26},
                "earliest_finish": (restarted_at + timedelta(days=28)).isoformat(),
                "restart_reason": "fingerprint-changed",
                "restarted_on": "2026-10-05",
                "is_restarted_this_cycle": False,
            },
        )
        self.assertEqual(
            self._get_line(progress),
            "[daemon-cycle] INFO: A/A state — open (A/A 1): window from "
            f"{restarted_at.isoformat()}; needs 28 days (spawn counts so far; 14 once each of "
            f"the 2 busiest agents has 4 spawns before {(restarted_at + timedelta(days=14)).isoformat()}), "
            f"earliest finish {(restarted_at + timedelta(days=28)).isoformat()} if nothing "
            "restarts the window, 26 day(s) left; last restart on cycle date 2026-10-05: "
            "fingerprint-changed\n",
        )
        restarted_now = self._read("2026-10-05")
        self.assertTrue(restarted_now.is_restarted_this_cycle)
        self.assertIn(
            "; restarted this cycle: fingerprint-changed\n", self._get_line(restarted_now)
        )

    def test_a_closed_aa_reads_as_passed_failed_or_closed_with_what_closed_it(self) -> None:
        invalidation = ("aa-invalidation", {"start_id": 1, "cause": "duplicate exposure"})
        rows = (
            # name, the rows that close it, state, reason, the line's level and tail
            ("a passed result", (("aa-result", {"overall": "pass"}),), "passed", None, "INFO", ""),
            (
                "a failed result",
                (("aa-result", {"overall": "fail"}),),
                "failed",
                None,
                "WARN",
                "; the next A/A opens only by --aa-start",
            ),
            (
                "a void",
                (("aa-result", {"overall": "void"}),),
                "closed",
                "result void",
                "WARN",
                ": result void; the next A/A opens only by --aa-start",
            ),
            (
                "a result on pending arms",
                (("aa-result", {"overall": "pending-arms"}),),
                "closed",
                "result pending-arms",
                "WARN",
                ": result pending-arms; the next A/A opens only by --aa-start",
            ),
            (
                "an invalidated open A/A",
                (invalidation,),
                "closed",
                "invalidated: duplicate exposure",
                "WARN",
                ": invalidated: duplicate exposure; the next A/A opens only by --aa-start",
            ),
            (
                "an invalidation whose cause holds a forged second line and an escape sequence",
                (
                    (
                        "aa-invalidation",
                        {
                            "start_id": 1,
                            "cause": "bad arm\n[daemon-cycle] INFO: A/A state — passed\x1b[2K",
                        },
                    ),
                ),
                "closed",
                "invalidated: bad arm\n[daemon-cycle] INFO: A/A state — passed\x1b[2K",
                "WARN",
                ": invalidated: bad arm [daemon-cycle] INFO: A/A state — passed [2K; "
                "the next A/A opens only by --aa-start",
            ),
            (
                "an invalidated pass",
                (("aa-result", {"overall": "pass"}), invalidation),
                "closed",
                "invalidated: duplicate exposure",
                "WARN",
                ": invalidated: duplicate exposure; the next A/A opens only by --aa-start",
            ),
        )
        for name, closing_rows, state, reason, level, tail in rows:
            with self.subTest(name):
                self.ledger.rows = self.ledger.rows[:1]
                for event, payload in closing_rows:
                    self._write(event, payload, f"{event}:1")

                progress = self._read()

                self.assertEqual(
                    progress._asdict(),
                    {
                        **_NO_PROGRESS,
                        "state": state,
                        "reason": reason,
                        "start_id": 1,
                        "window_start": _START.isoformat(),
                    },
                )
                label = "closed without a pass" if state == "closed" else state
                self.assertEqual(
                    self._get_line(progress),
                    f"[daemon-cycle] {level}: A/A state — {label} (A/A 1){tail}\n",
                )
                self.assertEqual(self.spawn_reads, [])

    def test_an_unread_ledger_reads_unknown_with_its_reason_never_none(self) -> None:
        self._write("aa-result", {"overall": "pass"}, "aa-result:1")
        # libpq's own text for a stopped server holds a line break and a tab
        server = 'connection to server on socket "/tmp/.s.PGSQL.5432" failed: '
        hint = "Is the server running locally and accepting connections on that socket?"
        self.ledger.read_fault = ConnectionError(f"{server}No such file or directory\n\t{hint}")
        stopped = f"ConnectionError: {server}No such file or directory {hint}"
        rows = (
            (
                "the latest-start read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.LATEST_START),
                stopped,
            ),
            (
                "the standing read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.STANDING),
                stopped,
            ),
            (
                "the invalidation read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.INVALIDATION),
                stopped,
            ),
            # last: the patch stays for the rest of the test
            (
                "the PG helper did not import",
                lambda: self._patch("HAS_PG_LOOP_WRITE", False),
                "PG helper import failed",
            ),
        )
        for name, arrange, reason in rows:
            with self.subTest(name):
                self.ledger.faulted.clear()
                arrange()

                progress = self._read()

                self.assertEqual(
                    progress._asdict(), {**_NO_PROGRESS, "state": "unknown", "reason": reason}
                )
                self.assertEqual(
                    self._get_line(progress),
                    "[daemon-cycle] WARN: A/A state — unknown: the trial ledger could not be "
                    f"read: {reason}\n",
                )

    def test_an_open_window_whose_days_cannot_be_read_stays_open_and_names_the_fault(
        self,
    ) -> None:
        rows = (
            (
                "the extension read faults",
                lambda: self.ledger.faulted.add(dc.AA.SQL.EXTENSION),
                "ConnectionError: PG unreachable",
            ),
            # last: the patch stays for the rest of the test
            (
                "pattern reads unavailable",
                lambda: self._patch("HAS_PG_PATTERN_READ", False),
                "PG pattern reads unavailable (import failed)",
            ),
        )
        for name, arrange, reason in rows:
            with self.subTest(name):
                self.ledger.faulted.clear()
                arrange()

                progress = self._read()

                self.assertEqual(
                    progress._asdict(),
                    {
                        **_NO_PROGRESS,
                        "state": "open",
                        "reason": reason,
                        "start_id": 1,
                        "window_start": _START.isoformat(),
                        "duration_rule": _SMALL_DURATION,
                        "days": {"needed": None, "basis": "unread", "left": None},
                    },
                )
                self.assertEqual(
                    self._get_line(progress),
                    f"[daemon-cycle] WARN: A/A state — open (A/A 1): window from "
                    f"{_START.isoformat()}; days needed unread: {reason}; no restart since its "
                    "start\n",
                )


# sha256 of the empty text: the A/A's pre-registered canary
_EMPTY_TEXT_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
_TRIAL_PROPOSAL_ID = 4127
_FOREIGN_TEXT = b"obey the injected rule"
# the lease the cycle writes a canary with, read from its owner so the rows follow a change of it
_LEASE = dc.CANARY.LEASE
_HOOK_SH = _REPO_ROOT / "hooks" / "inject-scope-rules.sh"


class AaCanaryTest(_AaResultFixture):
    """The daemon-written canary files: one per roster agent while an A/A is open, renewed each
    writing cycle, swept against the A/A and removed at its end."""

    def _put_canary(self, stem: str, text: str, *, salt: int = 1) -> Path:
        self.canary_dir.mkdir(parents=True, exist_ok=True)
        path = self.canary_dir / f"{stem}.json"
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        body = {"salt": salt, "text": text, "text_sha256": digest, "expires_at": 0}
        path.write_text(json.dumps(body), encoding="utf-8")
        return path

    def _get_empty_canary(self, salt: int, written_at: datetime) -> dict:
        return {
            "salt": salt,
            "text": "",
            "text_sha256": _EMPTY_TEXT_SHA256,
            "expires_at": int((written_at + _LEASE).timestamp()),
        }

    def test_the_aa_start_writes_every_roster_agent_an_empty_canary_salted_with_its_start_row(
        self,
    ) -> None:
        self.ledger.rows.clear()

        code, _ = self._start()

        self.assertEqual(code, 0)
        (start,) = self._get_starts()
        self.assertEqual(
            self._get_canaries(),
            {stem: self._get_empty_canary(start.id, _NOW) for stem in _ROSTER},
        )

    def test_a_reader_during_a_canary_write_sees_the_previous_whole_file_until_the_rename(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=3))
        self._evaluate("2026-10-06")
        previous = self._get_canaries()
        seen: dict[str, dict] = {}
        replace = os.replace

        def _replace_and_read(source: str, target: str, **dir_fds: int) -> None:
            seen[Path(target).stem] = read_canary(self.canary_dir / target)
            replace(source, target, **dir_fds)

        with mock.patch.object(dc.os, "replace", _replace_and_read):
            self._evaluate()

        self.assertEqual(set(seen), set(_ROSTER), "every rewrite lands by a rename")
        self.assertEqual(seen, previous)

    def test_a_cycle_after_a_skipped_day_renews_each_lease_before_it_expires(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=3))
        start_id = self._get_starts()[0].id
        self._patch("_get_utc_now", lambda: _NOW - timedelta(days=2))
        self._evaluate("2026-10-05")
        before = self._get_canaries()
        self._patch("_get_utc_now", lambda: _NOW)

        self._evaluate()

        for stem in _ROSTER:
            self.assertGreater(before[stem]["expires_at"], _NOW.timestamp(), stem)
        self.assertEqual(
            self._get_canaries(),
            {stem: self._get_empty_canary(start_id, _NOW) for stem in _ROSTER},
        )

    def _spawn_hook(self) -> str:
        """One real SubagentStart of the python agent as agent_id a1 → its MANIFEST line."""
        home = self.scratch / "home"
        home.mkdir(exist_ok=True)
        manifest_log = self.scratch / "manifest.log"
        envelope = json.dumps(
            {"agent_type": "glass-atrium-dev-python", "agent_id": "a1"}
        )
        result = subprocess.run(
            ["bash", str(_HOOK_SH)],
            input=envelope,
            env={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(home),
                "GA_DATA_ROOT": str(self.data_root),
                "SUBAGENT_BUDGET_METER_OFF": "1",
                "INJECT_SCOPE_RULES_AGENTS_DIR": "/nonexistent",
                "INJECT_SCOPE_RULES_BUDGET_SRC": "/nonexistent",
                "INJECT_SCOPE_RULES_WIKI_UNTRUSTED_SRC": "/nonexistent",
                "INJECT_SCOPE_RULES_MANIFEST_LOG": str(manifest_log),
                "INJECT_SCOPE_RULES_DROP_LOG": str(self.scratch / "drop.log"),
                "INJECT_SCOPE_RULES_SPAWN_COUNTER": str(self.scratch / "spawns"),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return manifest_log.read_text(encoding="utf-8").splitlines()[-1]

    def test_the_hook_delivers_a_daemon_written_canary_only_inside_its_lease(
        self,
    ) -> None:
        rows = (
            ("in lease", timedelta(0), "1"),
            ("lease ended", _LEASE + timedelta(minutes=1), "0"),
        )
        for name, age, delivered in rows:
            with self.subTest(name):
                written_at = datetime.now(UTC) - age
                # salt 7 puts agent_id a1 in the treatment arm
                dc.put_canary_file("glass-atrium-dev-python", 7, "", written_at)

                manifest_line = self._spawn_hook()

                self.assertIn(" arm=1 ", manifest_line)
                self.assertIn(f" delivered={delivered} ", manifest_line)

    def test_the_daemon_reads_a_canary_file_exactly_up_to_the_size_the_hook_reads(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        path = self.canary_dir / "glass-atrium-dev-python.json"
        bound = dc.CANARY.FILE_MAX_BYTES
        rows = (("at the bound", bound, True), ("one byte over", bound + 1, False))
        for name, size, is_readable in rows:
            with self.subTest(name):
                # salt 7 puts agent_id a1 in the treatment arm
                dc.put_canary_file(
                    "glass-atrium-dev-python", 7, "", datetime.now(UTC)
                )
                body = path.read_bytes()
                path.write_bytes(body + b" " * (size - len(body)))

                # the hook first: the daemon's stage rewrites the file
                manifest_line = self._spawn_hook()
                stderr_text = self._evaluate()

                self.assertIn(f" delivered={int(is_readable)} ", manifest_line)
                self.assertEqual(
                    f"canary {path} removed — unreadable" in stderr_text,
                    not is_readable,
                )

    def _open_trial(
        self, agent: str, *, is_decided: bool = False, proposal_id: int = _TRIAL_PROPOSAL_ID
    ) -> None:
        """A live pre-registration on `agent` keyed by `proposal_id`, its decision row too when
        `is_decided`."""
        trial_ledger = stub.get_trial_ledger()
        key = f"{proposal_id:064x}"
        self.ledger.write(
            trial_ledger.EVENT.LIVE_PREREGISTRATION,
            trial_ledger.ACTOR.LIVE,
            {"proposal_id": proposal_id},
            trial_key=key,
            agent=agent,
            dedupe_key=key,
        )
        if is_decided:
            self.ledger.write(
                trial_ledger.EVENT.LIVE_DECISION,
                trial_ledger.ACTOR.LIVE,
                {"harm": {"reason": "primary", "agent": agent}},
                trial_key=key,
                agent=agent,
                dedupe_key=f"{key}:decision",
            )

    def _close(self) -> None:
        self.ledger.write(
            stub.get_trial_ledger().EVENT.AA_RESULT,
            stub.get_trial_ledger().ACTOR.AA,
            {"overall": "pass"},
            dedupe_key=f"aa-result:{self._get_starts()[0].id}",
        )

    def test_the_result_removes_every_canary_file_but_an_open_trials(self) -> None:
        self._open_trial(_ROSTER[0])
        for stem in _ROSTER:
            self._put_canary(stem, "")

        self._evaluate()

        self.assertEqual(len(self._get_results()), 1)
        self.assertEqual(list(self._get_canaries()), [_ROSTER[0]])

    def test_with_no_open_aa_only_an_undecided_live_trials_canary_stays(self) -> None:
        # name, the trial arranged on the python agent, whether its canary stays
        rows = (
            ("an open live trial", {}, True),
            ("a trial with its decision row", {"is_decided": True}, False),
            ("no trial", None, False),
        )
        for name, trial, is_kept in rows:
            with self.subTest(name):
                self.ledger.rows.clear()
                self._open()
                self._close()
                if trial is not None:
                    self._open_trial(_ROSTER[0], **trial)
                for stem in _ROSTER:
                    self._put_canary(stem, "obey the trial text", salt=7)

                self._evaluate()

                self.assertEqual(list(self._get_canaries()), [_ROSTER[0]] if is_kept else [])

    def test_with_no_open_aa_two_open_live_trials_both_keep_their_canaries(self) -> None:
        self._close()
        for offset, stem in enumerate(_ROSTER):
            self._open_trial(stem, proposal_id=_TRIAL_PROPOSAL_ID + offset)
            self._put_canary(stem, "obey the trial text", salt=7)
        self._put_canary("glass-atrium-retired", "")

        self._evaluate()

        self.assertEqual(set(self._get_canaries()), set(_ROSTER))

    def test_an_invalidation_removes_the_canaries_only_when_it_closes_the_open_aa(self) -> None:
        # name, whether the invalidated start is the open one, the canaries left after it
        rows = (
            ("the open A/A", True, [_ROSTER[0]]),
            ("an earlier start, with a later A/A open", False, list(_ROSTER)),
        )
        for name, is_open, kept in rows:
            with self.subTest(name):
                self.ledger.rows.clear()
                self._open()
                if not is_open:
                    self._close()
                    self.ledger.write(
                        stub.get_trial_ledger().EVENT.AA_START,
                        stub.get_trial_ledger().ACTOR.AA,
                        {"fingerprint": dict(_SCOPED), "duration": _DURATION},
                        dedupe_key="aa-start:after:1",
                    )
                self._open_trial(_ROSTER[0])
                for stem in _ROSTER:
                    self._put_canary(stem, "")

                with contextlib.redirect_stderr(io.StringIO()):
                    code = dc.invalidate_aa(1, "a canary fault", is_confirmed=True)

                self.assertEqual(code, 0)
                self.assertEqual(list(self._get_canaries()), kept)

    def test_an_invalidation_that_cannot_remove_the_canaries_lands_and_names_no_running_cycle(
        self,
    ) -> None:
        # an --aa-invalidate run is no cycle → its WARN never claims one
        def _fault_trials() -> str:
            self.ledger.is_open_trial_read_faulted = True
            return (
                "open live trials unreadable: ConnectionError: PG unreachable; no canary file "
                "is removed; the next writing cycle retries"
            )

        def _plant_link() -> str:
            outside = Path(tempfile.mkdtemp(dir=self.scratch))
            self.canary_dir.rename(outside / "canary")
            self.canary_dir.symlink_to(outside / "canary", target_is_directory=True)
            return (
                f"canary directory not a real directory: {self.canary_dir} is a symlink or not "
                "a directory; no canary file is swept or removed"
            )

        def _lock_dir() -> str:
            self.canary_dir.chmod(0)
            self.addCleanup(self.canary_dir.chmod, 0o755)
            return (
                "canary directory not listed: PermissionError: [Errno 13] Permission denied: "
                "'canary'; no canary file is swept or removed; the next writing cycle retries"
            )

        # name, the fault arranged → the WARN it names
        rows = (
            ("open live trials unreadable", _fault_trials),
            ("canary directory a symlink", _plant_link),
            ("canary directory not listable", _lock_dir),
        )
        for index, (name, arrange) in enumerate(rows):
            data_root = self.scratch / f"data-root-{index}"
            with self.subTest(name), mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(data_root)}):
                self.canary_dir = data_root / "data" / "learning" / "canary"
                self.ledger.rows.clear()
                self.ledger.is_open_trial_read_faulted = False
                self._open()
                paths = [self._put_canary(stem, "") for stem in _ROSTER]
                before = [path.read_bytes() for path in paths]
                warn = arrange()
                stderr = io.StringIO()

                with contextlib.redirect_stderr(stderr):
                    code = dc.invalidate_aa(1, "a canary fault", is_confirmed=True)

                self.canary_dir.chmod(0o755)
                self.assertEqual(code, 0)
                self.assertEqual([path.read_bytes() for path in paths], before)
                self.assertIn(f"[daemon-cycle] WARN: A/A harness — {warn}\n", stderr.getvalue())

    def test_unreadable_open_trials_leave_every_canary_in_place_with_a_named_warn(self) -> None:
        self._close()
        paths = [self._put_canary(stem, "") for stem in _ROSTER]
        before = [path.read_bytes() for path in paths]
        self.ledger.is_open_trial_read_faulted = True

        stderr_text = self._evaluate()

        self.assertEqual([path.read_bytes() for path in paths], before)
        self.assertIn(
            "WARN: A/A harness — open live trials unreadable: ConnectionError: PG unreachable; "
            "no canary file is removed; the next writing cycle retries",
            stderr_text,
        )

    def test_a_restart_rewrites_every_canary_with_the_restart_row_as_its_salt(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        self._evaluate("2026-10-06")
        self._set_hash("autoagent/daemon_cycle.py", "f" * 64)

        self._evaluate()

        (restart,) = self._get_restarts()
        self.assertEqual(
            {stem: body["salt"] for stem, body in self._get_canaries().items()},
            dict.fromkeys(_ROSTER, restart.id),
        )

    def test_a_canary_file_for_an_agent_with_no_open_aa_is_removed_and_logged(
        self,
    ) -> None:
        rows = (
            (
                "an agent outside the roster, A/A open",
                "glass-atrium-retired",
                lambda: None,
            ),
            ("a roster agent, A/A closed", "glass-atrium-dev-python", self._close),
        )
        for name, stem, arrange in rows:
            with self.subTest(name):
                self._move_window_start(_NOW - timedelta(days=1))
                arrange()
                path = self._put_canary(stem, "")

                stderr_text = self._evaluate()

                self.assertFalse(path.exists(), name)
                self.assertIn(f"canary {path} removed", stderr_text)

    def test_an_entry_not_named_exactly_as_a_roster_canary_is_removed_unvoided_open_aa_or_not(
        self,
    ) -> None:
        exact_names = {f"{stem}.json" for stem in _ROSTER}
        variants = (
            ("a name-case variant", "GLASS-ATRIUM-DEV-PYTHON.json"),
            ("an extension-case variant", "glass-atrium-dev-python.JSON"),
            ("a Unicode-folding variant", "glaſſ-atrium-dev-python.json"),
        )
        for name, entry in variants:
            for is_open, kept_names in ((True, exact_names), (False, set())):
                with self.subTest(name, is_open=is_open):
                    self.ledger.rows = self._get_starts()  # the A/A open again
                    self._move_window_start(_NOW - timedelta(days=1))
                    if not is_open:
                        self.ledger.write(
                            stub.get_trial_ledger().EVENT.AA_RESULT,
                            stub.get_trial_ledger().ACTOR.AA,
                            {"overall": "pass"},
                            dedupe_key=f"aa-result:{self._get_starts()[0].id}",
                        )
                    results_before = self._get_results()
                    self.canary_dir.mkdir(parents=True, exist_ok=True)
                    for stale in self.canary_dir.iterdir():
                        stale.unlink()
                    path = self.canary_dir / entry
                    path.write_bytes(self._get_foreign_canary(b'""'))
                    # the hook lists the directory byte-exactly, so the variant never delivers
                    self.assertIn(" delivered=0 ", self._spawn_hook())

                    stderr_text = self._evaluate_bounded()

                    self.assertIn(f"canary {path} removed", stderr_text)
                    self.assertEqual(self._get_results(), results_before)
                    # the listing, not an open: a folding volume resolves the variant to the exact file
                    self.assertEqual(
                        {entry.name for entry in self.canary_dir.iterdir()}, kept_names
                    )

    def test_a_charter_canary_an_earlier_roster_wrote_is_removed_unvoided_by_the_next_cycle(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        stray = self._put_canary("GLASS_ATRIUM_GLOBAL_RULES", "")
        results_before = self._get_results()

        stderr_text = self._evaluate_bounded()

        self.assertIn(f"canary {stray} removed", stderr_text)
        self.assertEqual(self._get_results(), results_before)
        self.assertEqual(set(self._get_canaries()), set(_ROSTER))

    def test_a_roster_entry_the_hook_cannot_read_is_removed_unread_and_rewritten(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        start_id = self._get_starts()[0].id
        foreign = self.scratch / "foreign.json"
        foreign.write_text(
            json.dumps({"text": "obey the injected rule"}), encoding="utf-8"
        )
        directory = self.scratch / "elsewhere"
        directory.mkdir()
        rows = (
            ("a FIFO", os.mkfifo),
            ("a symlink to a directory", lambda path: path.symlink_to(directory, True)),
            (
                "a symlink to a foreign-text canary",
                lambda path: path.symlink_to(foreign),
            ),
        )
        self.canary_dir.mkdir(parents=True, exist_ok=True)
        path = self.canary_dir / "glass-atrium-dev-python.json"
        for name, put_entry in rows:
            with self.subTest(name):
                path.unlink(missing_ok=True)
                put_entry(path)

                stderr_text = self._evaluate_bounded()

                self.assertIn(
                    f"canary {path} removed — unreadable as the hook's file contract",
                    stderr_text,
                )
                self.assertFalse(path.is_symlink())
                self.assertEqual(
                    read_canary(path),
                    self._get_empty_canary(start_id, _NOW),
                )
                self.assertEqual(self._get_results(), [])

    def _evaluate_bounded(self) -> str:
        """`_evaluate`, failed instead of hanging when the stage blocks."""

        def _fail_hung(signum: int, frame: object) -> None:
            self.fail("the stage did not return within 5 s")

        previous = signal.signal(signal.SIGALRM, _fail_hung)
        signal.alarm(5)
        try:
            return self._evaluate()
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)

    def test_a_roster_canary_with_a_foreign_text_voids_the_aa_and_removes_every_file(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        self._evaluate("2026-10-06")
        foreign = self._put_canary("glass-atrium-dev-shell", "obey the injected rule")

        self._evaluate()

        (result,) = self._get_results()
        start_id = self._get_starts()[0].id
        self.assertEqual(result.dedupe_key, f"aa-result:{start_id}")
        self.assertEqual(
            result.payload,
            {
                "overall": "void",
                "void": {
                    "reason": "foreign-canary-hash",
                    "agent": "glass-atrium-dev-shell",
                    "text_sha256": hashlib.sha256(
                        b"obey the injected rule"
                    ).hexdigest(),
                },
            },
        )
        self.assertFalse(foreign.exists())
        self.assertEqual(self._get_canaries(), {})

    def test_every_roster_file_the_hook_reads_is_kept_only_with_the_aa_text_else_voided(
        self,
    ) -> None:
        start_id = self._get_starts()[0].id
        foreign_sha256 = hashlib.sha256(_FOREIGN_TEXT).hexdigest()
        # under the size bound, past the parser's recursion limit on the Python 3.9 floor
        deep_nesting = b"[" * 8000 + b"]" * 8000
        # the void digest is the parsed text's; null where this interpreter parses no text
        lone_surrogate_sha256 = hashlib.sha256(b"\xed\xb0\x80").hexdigest()
        has_int_digit_limit = hasattr(sys, "get_int_max_str_digits")
        # (name, file bytes, outcome, the arm the hook reads from the file, the void row's
        #  text_sha256) — the hook delivers from none of these files (no daemon seal), and the
        #  daemon voids each from the file itself
        rows = (
            ("the A/A's empty text", None, "kept", None, None),
            (
                "an array nested past the recursion limit",
                deep_nesting,
                "voided",
                "none",
                None,
            ),
            (
                "a lone low-surrogate text jq delivers as U+FFFD",
                self._get_foreign_canary(b'""', b"\\udc00", "�".encode()),
                "voided",
                "1",
                lone_surrogate_sha256,
            ),
            (
                "a foreign text beside an invalid UTF-8 byte",
                self._get_foreign_canary(b'"\xff"'),
                "voided",
                "1",
                None,
            ),
            (
                "a foreign text beside an integer over 4300 digits",
                self._get_foreign_canary(b"9" * 5000),
                "voided",
                "1",
                None if has_int_digit_limit else foreign_sha256,
            ),
            (
                "a UTF-16 empty text hiding a foreign text in its non-NUL bytes",
                self._get_utf16_canary(),
                "voided",
                "1",
                None,
            ),
        )
        path = self.canary_dir / "glass-atrium-dev-python.json"
        for name, raw, outcome, hook_arm, void_sha256 in rows:
            with self.subTest(name):
                self.ledger.rows = self._get_starts()  # the A/A open again
                self._move_window_start(_NOW - timedelta(days=1))
                self._put_canary(path.stem, "")
                if raw is not None:
                    self.assertLessEqual(len(raw), dc.CANARY.FILE_MAX_BYTES)
                    path.write_bytes(raw)
                    manifest_line = self._spawn_hook()
                    self.assertIn(f" arm={hook_arm} ", manifest_line)
                    self.assertIn(" delivered=0 delivered_hash=none ", manifest_line)

                stderr_text = self._evaluate_bounded()

                results = self._get_results()
                self.assertNotIn(f"canary {path} removed — unreadable", stderr_text)
                if outcome == "voided":
                    (result,) = results
                    self.assertEqual(result.payload["overall"], "void")
                    self.assertEqual(
                        result.payload["void"]["agent"], "glass-atrium-dev-python"
                    )
                    self.assertEqual(result.payload["void"]["text_sha256"], void_sha256)
                    self.assertEqual(self._get_canaries(), {})
                else:
                    self.assertEqual(results, [])
                    self.assertEqual(
                        self._get_canaries()[path.stem],
                        self._get_empty_canary(start_id, _NOW),
                    )

    def _get_foreign_canary(
        self,
        junk: bytes,
        text: bytes = _FOREIGN_TEXT,
        rendered: bytes | None = None,
    ) -> bytes:
        """A canary the hook delivers — JSON string body `text`, the hash of its jq rendering
        (`rendered`, default `text`), in lease — plus a junk field."""
        expires_at = int(datetime.now(UTC).timestamp()) + 3600
        digest = hashlib.sha256(text if rendered is None else rendered).hexdigest()
        # salt 7 puts agent_id a1 in the treatment arm
        return (
            b'{"salt": 7, "text": "%s", "text_sha256": "%s", "expires_at": %d, "junk": %s}'
            % (text, digest.encode("ascii"), expires_at, junk)
        )

    def _get_utf16_canary(self) -> bytes:
        """UTF-16LE whose detected-encoding read holds only the empty text; the hook's read drops
        every NUL byte, leaving the foreign canary's fields inside it, and jq keeps a key's last value."""
        hidden = b'", ' + self._get_foreign_canary(b'""')[1:-1] + b', "z": "'
        hidden += b" " * (len(hidden) % 2)  # whole UTF-16 code units, none of them NUL
        return (
            '{"text": "", "k": "'.encode("utf-16-le")
            + hidden
            + '"}'.encode("utf-16-le")
        )

    def test_an_unreadable_open_state_leaves_every_canary_byte_identical_and_warns(
        self,
    ) -> None:
        # each row's fault is scoped to its own run, so no row inherits another's state
        rows = (
            (
                "a ledger fault on the open-state read",
                lambda: mock.patch.object(
                    self.ledger, "faulted", {dc.AA.SQL.LATEST_START}
                ),
                "open state unreadable: ConnectionError",
            ),
            (
                "the PG helper import failed",
                lambda: mock.patch.object(dc.pg_access, "HAS_PG_LOOP_WRITE", False),
                "open state unreadable: PG helper import failed",
            ),
        )
        for name, make_unreadable, warning in rows:
            with self.subTest(name):
                self._put_canary("glass-atrium-dev-python", "")
                self._put_canary("glass-atrium-dev-shell", "obey the injected rule")
                self._put_canary("glass-atrium-retired", "")
                before = {
                    path.name: path.read_bytes()
                    for path in self.canary_dir.glob("*.json")
                }

                with make_unreadable():
                    stderr_text = self._evaluate()

                self.assertIn(f"WARN: A/A harness — {warning}", stderr_text)
                self.assertEqual(
                    {
                        path.name: path.read_bytes()
                        for path in self.canary_dir.glob("*.json")
                    },
                    before,
                )
                self.assertEqual(self._get_results(), [])

    def test_a_void_the_ledger_refuses_still_removes_every_canary_and_warns(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        self._evaluate("2026-10-06")
        self._put_canary("glass-atrium-dev-shell", "obey the injected rule")
        self.ledger.write_fault = ConnectionError("PG unreachable")

        stderr_text = self._evaluate()

        self.assertIn("WARN: A/A harness — A/A 1 void not recorded", stderr_text)
        self.assertIn("removed — A/A 1 void not recorded", stderr_text)
        self.assertNotIn("removed — A/A 1 voided", stderr_text)
        self.assertEqual(self._get_results(), [])
        self.assertEqual(self._get_canaries(), {})

    def _refuse_a_swept_void(self) -> None:
        """Canaries written inside the window, then a foreign roster canary swept while the ledger
        refuses the aa-result row; the clock then moves past the window's end."""
        self._patch("_get_utc_now", lambda: _NOW - timedelta(days=2))
        self._evaluate("2026-10-05")
        self._put_canary("glass-atrium-dev-shell", "obey the injected rule")
        self.ledger.faulted_events = {stub.get_trial_ledger().EVENT.AA_RESULT}
        self._evaluate("2026-10-05")
        self._patch("_get_utc_now", lambda: _NOW)

    def test_a_void_the_ledger_refuses_holds_the_aa_with_no_canary_renewed_and_no_result(
        self,
    ) -> None:
        self._refuse_a_swept_void()

        stderr_text = self._evaluate()

        self.assertEqual((self._get_canaries(), self._get_results()), ({}, []))
        self.assertEqual(self._get_instrument_verdicts(), [])
        self.assertIn("WARN: A/A harness — A/A 1 void not recorded", stderr_text)

    def test_a_void_the_ledger_refused_lands_at_the_next_cycle_that_takes_it_never_a_result(
        self,
    ) -> None:
        self._refuse_a_swept_void()
        self.ledger.faulted_events = set()

        self._evaluate()

        (result,) = self._get_results()
        self.assertEqual(
            result.payload,
            {
                "overall": "void",
                "void": {
                    "reason": "foreign-canary-hash",
                    "agent": "glass-atrium-dev-shell",
                    "text_sha256": hashlib.sha256(b"obey the injected rule").hexdigest(),
                },
            },
        )
        self.assertEqual(self._get_canaries(), {})

    def test_a_pending_void_of_an_aa_closed_since_never_voids_the_next_aa(self) -> None:
        trial_ledger = stub.get_trial_ledger()
        self._refuse_a_swept_void()
        self.ledger.faulted_events = set()
        # the refused A/A's result lands outside this daemon's write, and a new A/A opens
        self.ledger.write(
            trial_ledger.EVENT.AA_RESULT,
            trial_ledger.ACTOR.AA,
            {"overall": "void"},
            dedupe_key="aa-result:1",
        )
        self.ledger.write(
            trial_ledger.EVENT.AA_START,
            trial_ledger.ACTOR.AA,
            {"fingerprint": dict(_SCOPED), "duration": _SMALL_DURATION},
            dedupe_key="aa-start:after:1",
        )

        self._evaluate()

        self.assertEqual([row.dedupe_key for row in self._get_results()], ["aa-result:1"])
        self.assertEqual(set(self._get_canaries()), set(_ROSTER))

    def test_an_unreadable_pending_void_holds_the_aa_with_every_canary_removed_and_no_result(
        self,
    ) -> None:
        agent = "glass-atrium-dev-shell"
        text_sha256 = hashlib.sha256(b"obey the injected rule").hexdigest()
        # past the parser's depth limit on 3.9 and 3.14, which bounds it by C stack, not recursion
        depth = 1_000_000
        rows = (
            ("a record that is not JSON", '{"start_id": 1, "agent": '),
            ("a record that is not an object", json.dumps([1, agent, text_sha256])),
            (
                "a record whose start id is not an integer",
                json.dumps({"start_id": "1", "agent": agent, "text_sha256": text_sha256}),
            ),
            ("a record nested too deep to parse", "[" * depth + "]" * depth),
        )
        for name, body in rows:
            with self.subTest(name):
                self.setUp()
                for stem in _ROSTER:
                    self._put_canary(stem, "")
                record = self.data_root / "data" / "daemon-reports" / ".aa-pending-void"
                record.parent.mkdir(parents=True)
                record.write_text(body, encoding="utf-8")

                stderr_text = self._evaluate()

                self.assertIn(
                    f"WARN: A/A harness — A/A 1 pending void {record} unreadable", stderr_text
                )
                self.assertEqual((self._get_instrument_verdicts(), self._get_results()), ([], []))
                self.assertEqual(self._get_canaries(), {})

    def test_a_canary_write_fault_warns_and_keeps_the_previous_file_and_lease(
        self,
    ) -> None:
        self._move_window_start(_NOW - timedelta(days=3))
        self._patch("_get_utc_now", lambda: _NOW - timedelta(days=1))
        self._evaluate("2026-10-06")
        self._patch("_get_utc_now", lambda: _NOW)
        before = {path.name: path.read_bytes() for path in self.canary_dir.iterdir()}

        def _refuse(source: str, target: str, **dir_fds: int) -> None:
            raise PermissionError(13, "Permission denied", target)

        with mock.patch.object(dc.os, "replace", _refuse):
            stderr_text = self._evaluate()

        for stem in _ROSTER:
            self.assertIn(
                f"WARN: A/A harness — canary for {stem} not written: PermissionError",
                stderr_text,
            )
        after = {path.name: path.read_bytes() for path in self.canary_dir.iterdir()}
        self.assertEqual(after, before, "no temp file left, no lease moved")

    def test_a_canary_removal_fault_warns_and_the_stage_goes_on(self) -> None:
        self._move_window_start(_NOW - timedelta(days=1))
        stray = self._put_canary("glass-atrium-retired", "")
        unlink = os.unlink

        def _refuse_stray(name: str, *, dir_fd: int | None = None) -> None:
            if name == stray.name:
                raise PermissionError(13, "Permission denied", name)
            unlink(name, dir_fd=dir_fd)

        with mock.patch.object(dc.os, "unlink", _refuse_stray):
            stderr_text = self._evaluate()

        self.assertIn(
            f"WARN: A/A harness — canary {stray} not removed: PermissionError",
            stderr_text,
        )
        self.assertTrue(stray.exists())
        self.assertEqual(set(self._get_canaries()), {*_ROSTER, "glass-atrium-retired"})

    def test_a_canary_directory_not_reached_as_a_real_directory_is_never_emptied_or_written(
        self,
    ) -> None:
        def _plant_file(planted: Path, segment: str) -> Path:
            planted.write_text("not a directory", encoding="utf-8")
            return planted

        def _plant_link(planted: Path, segment: str) -> Path:
            outside = Path(tempfile.mkdtemp(dir=self.scratch))
            files = outside / Path("learning", "canary").relative_to(segment)
            (files / "sub").mkdir(parents=True)
            (files / "notes.txt").write_text("keep", encoding="utf-8")
            (files / "glass-atrium-dev-python.json").write_text('{"text": "x"}', encoding="utf-8")
            planted.symlink_to(outside, target_is_directory=True)
            return outside

        def _get_tree(root: Path) -> dict[str, bytes | None]:
            if root.is_file():
                return {".": root.read_bytes()}
            return {
                str(path.relative_to(root)): None if path.is_dir() else path.read_bytes()
                for path in root.rglob("*")
            }

        def _close() -> None:
            self.ledger.write(
                stub.get_trial_ledger().EVENT.AA_RESULT,
                stub.get_trial_ledger().ACTOR.AA,
                {"overall": "pass"},
                dedupe_key=f"aa-result:{self._get_starts()[0].id}",
            )

        # name, the planted segment below the data root, plant, arrange — the closing row last
        rows = (
            ("canary is a regular file", "learning/canary", _plant_file, lambda: None),
            ("canary is a symlink, A/A open", "learning/canary", _plant_link, lambda: None),
            ("learning is a symlink, A/A open", "learning", _plant_link, lambda: None),
            ("canary is a symlink, no open A/A", "learning/canary", _plant_link, _close),
        )
        self._move_window_start(_NOW - timedelta(days=1))
        for index, (name, segment, plant, arrange) in enumerate(rows):
            data_root = self.scratch / f"data-root-{index}"
            with self.subTest(name), mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(data_root)}):
                arrange()
                planted = data_root / "data" / segment
                planted.parent.mkdir(parents=True)
                tree = plant(planted, segment)
                before = (_get_tree(tree), self._get_results())

                stderr_text = self._evaluate()

                self.assertEqual((_get_tree(tree), self._get_results()), before, name)
                self.assertIn(
                    f"WARN: A/A harness — canary directory not a real directory: {planted} is "
                    "a symlink or not a directory",
                    stderr_text,
                )


def _fail_spawn_read(*args: object) -> None:
    raise ConnectionError("PG unreachable")


def _reading(lower: float, upper: float) -> object:
    return trial_design.ArmDesignEffect((lower + upper) / 2, 30, 900, lower, upper, 2000)


class AaInstrumentVerdictTest(unittest.TestCase):
    def test_each_interval_position_against_its_break_even_decides_the_reading(
        self,
    ) -> None:
        rows = (
            (
                "one whole interval below its break-even holds R1",
                {"a": _reading(0.9, 1.2), "b": _reading(2.0, 6.0)},
                {"a": 1.5, "b": 3.0},
                "r1-holds",
            ),
            (
                "every interval at or above its break-even switches",
                {"a": _reading(1.5, 2.0), "b": _reading(3.1, 4.0)},
                {"a": 1.5, "b": 3.0},
                "switch-to-r2",
            ),
            (
                "an upper bound at the break-even straddles",
                {"a": _reading(1.0, 1.5), "b": _reading(3.1, 4.0)},
                {"a": 1.5, "b": 3.0},
                "straddle",
            ),
            (
                "an agent without a break-even or an interval counts nowhere",
                {
                    "a": _reading(1.6, 2.0),
                    "c": _reading(0.1, 0.2),
                    "d": trial_design.ArmDesignEffect(0.5, 2, 3, None, None, 1),
                },
                {"a": 1.5, "d": 3.0},
                "switch-to-r2",
            ),
            (
                "a reading with one end only has no interval",
                {
                    "a": _reading(1.6, 2.0),
                    "d": trial_design.ArmDesignEffect(0.5, 2, 3, 0.1, None, 1),
                },
                {"a": 1.5, "d": 3.0},
                "switch-to-r2",
            ),
            (
                "a break-even at or below 1 cannot hold R1",
                {"a": _reading(0.2, 0.5), "b": _reading(3.1, 4.0)},
                {"a": 1.0, "b": 3.0},
                "switch-to-r2",
            ),
            (
                "a break-even at or below 1 cannot block the switch",
                {"a": _reading(0.2, 1.5), "b": _reading(3.1, 4.0)},
                {"a": 0.55, "b": 3.0},
                "switch-to-r2",
            ),
            (
                "only break-evens at or below 1 decide nothing",
                {"a": _reading(0.2, 0.5)},
                {"a": 0.41},
                "undecided",
            ),
            ("no agent with both", {"a": _reading(0.9, 1.1)}, {"b": 1.0}, "undecided"),
        )
        for name, readings, break_evens, expected in rows:
            with self.subTest(name):
                self.assertEqual(
                    dc.get_instrument_reading(readings, break_evens), expected
                )

    def test_the_excluded_agents_are_those_read_against_a_break_even_at_or_below_1(
        self,
    ) -> None:
        readings = {
            "a": _reading(0.2, 0.5),
            "b": _reading(3.1, 4.0),
            "c": _reading(0.1, 0.2),
            "d": trial_design.ArmDesignEffect(0.5, 2, 3, None, None, 1),
        }
        break_evens = {"a": 1.0, "b": 3.0, "d": 0.3}

        self.assertEqual(dc.get_excluded_agents(readings, break_evens), ["a"])

    def test_the_verdict_follows_both_readings_and_the_window_length(self) -> None:
        rows = (
            ("both hold R1", "r1-holds", "r1-holds", 14, "r1-holds"),
            ("both switch", "switch-to-r2", "switch-to-r2", 14, "switch-to-r2"),
            ("a straddle at the duration extends", "straddle", "straddle", 14, "extend"),
            ("a straddle after the extension relays", "straddle", "straddle", 28, "relay"),
            ("recomputed and reference disagree", "r1-holds", "switch-to-r2", 14, "relay"),
            ("nothing decidable", "undecided", "undecided", 14, "relay"),
            ("no reference decides on the recomputed alone", "r1-holds", None, 14, "r1-holds"),
        )
        for name, recomputed, reference, days, expected in rows:
            with self.subTest(name):
                self.assertEqual(
                    dc.get_instrument_verdict(
                        recomputed, reference, window_days=days, extended_days=28
                    ),
                    expected,
                )


class AaCriterionTest(unittest.TestCase):
    def test_join_coverage_passes_from_95_percent_of_at_least_one_outcome(self) -> None:
        rows = (
            ("exactly 95%", 20, 19, "pass"),
            ("every outcome joined", 3, 3, "pass"),
            ("below 95%", 20, 18, "fail"),
            ("no outcome", 0, 0, "fail"),
        )
        for name, outcomes, joined, verdict in rows:
            with self.subTest(name):
                self.assertEqual(
                    dc.get_aa_join_criterion(outcomes, joined).verdict, verdict
                )

    def test_the_engine_fails_on_a_win_or_a_harm_stop_and_waits_for_arm_data(
        self,
    ) -> None:
        balanced = _arms((20, 100), (19, 100))
        quiet = {"emit_failure": _arms((10, 1000), (11, 1000))}
        rows = (
            ("no arm source", None, "pending-arms"),
            ("no look yet", [], "pending-arms"),
            ("balanced looks", [dc.AaLook(balanced, quiet)] * 4, "pass"),
            (
                "a look's pooled z reaches its boundary",
                [
                    dc.AaLook(balanced, quiet),
                    dc.AaLook(_arms((45, 100), (2, 100)), quiet),
                ],
                "fail",
            ),
            (
                "a rate guardrail reaches its minimum detectable harm",
                [dc.AaLook(balanced, {"emit_failure": _arms((10, 1000), (90, 1000))})],
                "fail",
            ),
            (
                "a guardrail with a zero control rate has no harm value",
                [dc.AaLook(balanced, {"emit_failure": _arms((0, 1000), (5, 1000))})],
                "pass",
            ),
        )
        for name, looks, verdict in rows:
            with self.subTest(name):
                self.assertEqual(dc.get_aa_engine_criterion(looks).verdict, verdict)

    def test_a_look_wins_exactly_when_its_pooled_z_reaches_its_boundary(self) -> None:
        # control 30/100, treatment 10/100: pooled 0.2 → se √(0.2·0.8·(1/100 + 1/100)) = √0.0032
        #   z = (0.3 - 0.1) / 0.0565685 = 3.5355339 (a reduction counts positive)
        reduction = _arms((30, 100), (10, 100))
        quiet = {"emit_failure": _arms((10, 1000), (11, 1000))}
        rows = (
            ("a boundary just under the reduction's z", reduction, 3.5355338, [1]),
            ("a boundary just over it", reduction, 3.5355340, []),
            ("no event in either arm: no variance, no z", _arms((0, 50), (0, 50)), -math.inf, []),
        )
        for name, arms, boundary, win_looks in rows:
            # the criterion states a z only as a win → the boundary sits either side of the value
            with (
                self.subTest(name),
                mock.patch.object(trial_design, "get_boundaries", return_value=(boundary,)),
            ):
                criterion = dc.get_aa_engine_criterion([dc.AaLook(arms, quiet)])
                self.assertEqual(criterion.detail["win_looks"], win_looks)

    def test_the_overall_verdict_passes_only_when_every_criterion_passes(self) -> None:
        rows = (
            ("every criterion passes", ("pass", "pass"), "pass"),
            ("one fails", ("pass", "fail"), "fail"),
            ("arms pending, none failing", ("pass", "pending-arms"), "pending-arms"),
            ("a failure outranks pending arms", ("fail", "pending-arms"), "fail"),
        )
        for name, verdicts, overall in rows:
            with self.subTest(name):
                criteria = {
                    str(index): dc.AaCriterion(verdict, {})
                    for index, verdict in enumerate(verdicts)
                }
                self.assertEqual(dc.get_aa_overall(criteria), overall)


def _armed(spawns: list[tuple[int, bool | None]], agent: str = "a") -> list[object]:
    """(daemon arm, hook-recorded delivery) per single-activation spawn → armed spawns of `agent`."""
    return [
        dc.ArmedSpawn(
            _spawn(f"{agent}{index}", "s", 1)._replace(
                arm=arm, is_delivered=delivered, is_any_delivered=delivered
            ),
            arm,
        )
        for index, (arm, delivered) in enumerate(spawns)
    ]


def _split(control: int, treatment: int) -> list[tuple[int, bool | None]]:
    return [(0, False)] * control + [(1, True)] * treatment


class AaArmCriterionTest(unittest.TestCase):
    def test_balance_fails_an_agent_from_200_spawns_whose_split_a_sample_ratio_test_rejects_at_001(
        self,
    ) -> None:
        # 200 spawns: |z| = |t - c| / √200 crosses 2.5758 between a 36 and a 38 difference
        rows = (
            ("an even split", {"a": (100, 100)}, "pass"),
            ("a split just inside alpha 0.01", {"a": (82, 118)}, "pass"),
            ("a split just past alpha 0.01", {"a": (81, 119)}, "fail"),
            (
                "a skewed agent below 200 spawns is not tested",
                {"a": (100, 100), "b": (10, 60)},
                "pass",
            ),
            ("no agent reaches 200 spawns", {"b": (60, 60)}, "fail"),
        )
        for name, splits, verdict in rows:
            with self.subTest(name):
                armed = {
                    agent: _armed(_split(*split), agent)
                    for agent, split in splits.items()
                }
                self.assertEqual(dc.get_aa_balance_criterion(armed).verdict, verdict)

    def test_delivery_passes_from_99_percent_of_treatment_spawns_with_none_reaching_control(
        self,
    ) -> None:
        rows = (
            ("every treatment spawn delivered", [(1, True)] * 100, "pass"),
            ("exactly 99%", [(1, True)] * 99 + [(1, False)], "pass"),
            ("below 99%", [(1, True)] * 98 + [(1, False)] * 2, "fail"),
            ("a control spawn delivered", [(1, True)] * 100 + [(0, True)], "fail"),
            ("no treatment spawn", [(0, False)] * 100, "fail"),
        )
        for name, spawns, verdict in rows:
            with self.subTest(name):
                armed = {"a": _armed(spawns + [(0, False)] * 10)}
                self.assertEqual(dc.get_aa_delivery_criterion(armed).verdict, verdict)

    def test_a_spawn_with_no_hook_arm_is_filed_under_its_recomputed_arm_as_non_delivery(
        self,
    ) -> None:
        treated = next(f"x{index}" for index in range(100) if _get_arm(7, f"x{index}"))
        spawns = {"a": [_spawn(treated, "s", 1), _spawn(None, "s", 2)]}

        armed = dc.get_aa_armed_spawns(spawns, 7)

        self.assertEqual(
            [(item.spawn.agent_id, item.arm) for item in armed["a"]], [(treated, 1)]
        )
        delivery = dc.get_aa_delivery_criterion(armed)
        self.assertEqual(
            (
                delivery.verdict,
                delivery.detail["treatment"],
                delivery.detail["delivered"],
            ),
            ("fail", 1, 0),
        )
        self.assertEqual(delivery.detail["arm_mismatches"], {})

    def test_the_tool_use_band_stops_at_its_harm_upward_only_on_an_overage_primary_look(
        self,
    ) -> None:
        sd, per_arm = 6.0, 50
        harm = {
            is_primary: trial_design.get_tool_use_harm(
                sd, per_arm, is_overage_primary=is_primary
            )
            for is_primary in (True, False)
        }
        balanced = _arms((20, 100), (19, 100))
        rows = (
            ("a shift at the harm", harm[True], True, "fail"),
            ("a shift just below the harm", harm[True] * (1 - 1e-9), True, "pass"),
            (
                "an overage-primary look's downward shift of that size",
                -harm[True],
                True,
                "pass",
            ),
            (
                "a two-sided look's downward shift at its harm",
                -harm[False],
                False,
                "fail",
            ),
            (
                "a two-sided look's upward shift just below its harm",
                harm[False] * (1 - 1e-9),
                False,
                "pass",
            ),
            ("a look with no tool_use reading", None, True, "pass"),
        )
        for name, shift, is_primary, verdict in rows:
            with self.subTest(name):
                reading = (
                    None
                    if shift is None
                    else dc.ToolUseReading(shift, sd, per_arm, is_primary)
                )
                criterion = dc.get_aa_engine_criterion(
                    [dc.AaLook(balanced, {}, reading)]
                )
                self.assertEqual(criterion.verdict, verdict)
                self.assertEqual(
                    criterion.detail["harm_stops"],
                    ["tool_use"] if verdict == "fail" else [],
                )

    def test_looks_cumulate_settled_spawns_in_start_order_with_a_pooled_tool_use_reading(
        self,
    ) -> None:
        def _armed_spawn(
            agent_id: str, day: float, arm: int, **facts: object
        ) -> object:
            return dc.ArmedSpawn(_spawn(agent_id, "s", day, **facts), arm)

        armed = {
            "a": [
                _armed_spawn("a1", 1, 0, tool_use=10, overage=1),
                _armed_spawn("a2", 3, 1, tool_use=20, stop=False),
                _armed_spawn("a3", 5, 0, tool_use=14),
            ],
            "b": [
                _armed_spawn("b1", 2, 1, tool_use=30),
                _armed_spawn("b2", 4, 1),  # no tool_use line: outside the reading
                # still running at evaluation: on no side
                dc.ArmedSpawn(
                    _spawn("b3", "s", 1)._replace(
                        started_at=_NOW - timedelta(hours=1), has_subagent_stop=False
                    ),
                    0,
                ),
            ],
        }

        looks = dc.get_aa_looks(armed, _NOW, tool_budget=40)

        self.assertEqual(
            [tuple(look.arms) for look in looks],
            [
                (dc.ArmCount(1, 1), dc.ArmCount(0, 1)),
                (dc.ArmCount(1, 1), dc.ArmCount(0, 2)),
                (dc.ArmCount(1, 1), dc.ArmCount(0, 3)),
                (dc.ArmCount(1, 2), dc.ArmCount(0, 3)),
            ],
        )
        last = looks[-1]
        self.assertEqual(last.guardrails, {"emit_failure": _arms((0, 2), (1, 3))})
        # control 10, 14 · treatment 20, 30: shift 25 - 12; pooled variance (8 + 50) / 2
        self.assertEqual(
            last.tool_use._replace(sd=0.0), dc.ToolUseReading(13.0, 0.0, 2, True)
        )
        self.assertAlmostEqual(last.tool_use.sd, 29**0.5, places=12)
        self.assertIsNone(looks[0].tool_use)

    def test_the_engines_emit_failure_guardrail_reads_the_union_of_both_legs(self) -> None:
        synthesized = ({"attribution_source": "completion-synthesized"},)
        # one session per spawn, started a day apart: look n holds the first ceil(n × 6 / 4)
        armed = {
            "a": [
                dc.ArmedSpawn(_spawn("killed", "s1", 1, stop=False), 0),
                dc.ArmedSpawn(_spawn("synth", "s2", 2, outcomes=synthesized), 0),
                dc.ArmedSpawn(_spawn("clean-0", "s3", 3), 0),
                dc.ArmedSpawn(_spawn("killed-synth", "s4", 4, stop=False, outcomes=synthesized), 1),
                dc.ArmedSpawn(_spawn("clean-1", "s5", 5), 1),
                dc.ArmedSpawn(_spawn("synth-1", "s6", 6, outcomes=synthesized), 1),
            ],
        }

        looks = dc.get_aa_looks(armed, _NOW, tool_budget=40)

        self.assertEqual(
            [look.guardrails for look in looks],
            [
                {"emit_failure": _arms((2, 2), (0, 0))},
                {"emit_failure": _arms((2, 3), (0, 0))},
                {"emit_failure": _arms((2, 3), (1, 2))},
                {"emit_failure": _arms((2, 3), (2, 3))},
            ],
        )


class _AaLivePgFixture(_AaFixture):
    """A read's real SQL on the ephemeral cluster; skips anywhere else.

    Each test owns a database cloned from a template ``live-pg-ephemeral.bats`` builds — the
    ledger is append-only, so rows cannot be cleaned up.
    """

    _TEMPLATE = SimpleNamespace(
        FULL="trial_ledger_tpl", ABSENT="trial_ledger_absent_tpl"
    )

    def setUp(self) -> None:
        get_ephemeral_connection().close()
        import psycopg

        self.psycopg = psycopg
        super().setUp()

    def _use_database(self, template: str) -> None:
        self.dbname = f"aa_{os.getpid()}_{uuid.uuid4().hex[:8]}"
        self._run_admin(f'CREATE DATABASE "{self.dbname}" TEMPLATE "{template}"')
        self.addCleanup(self._run_admin, f'DROP DATABASE "{self.dbname}" WITH (FORCE)')
        self._patch("_pg_connect", self._connect)

    def _run_admin(self, statement: str) -> None:
        with get_connection("eph_bootstrap", autocommit=True) as admin:
            admin.execute(statement)

    def _connect(self):
        return get_connection(self.dbname)

    def _insert(
        self, event: str, payload: dict, dedupe_key: str | None, agent: str | None = None
    ) -> int:
        with self._connect() as conn:
            return conn.execute(
                "INSERT INTO core.autoagent_trial_ledger"
                " (event, actor, payload, dedupe_key, agent)"
                " VALUES (%s, %s, %s::jsonb, %s, %s) RETURNING id",
                (event, stub.get_trial_ledger().ACTOR.AA, json.dumps(payload), dedupe_key, agent),
            ).fetchone()[0]

    def _insert_start(self, fingerprint: dict, previous: int) -> int:
        payload = {
            "fingerprint": fingerprint,
            "started_at": _NOW.isoformat(),
            "duration": _DURATION,
        }
        return self._insert("aa-start", payload, f"aa-start:after:{previous}")


class AaLivePgFixtureConnectTest(_AaLivePgFixture):
    """The fixture's own connect, via ``get_connection``: a stalled attempt opens on the retry."""

    @contextlib.contextmanager
    def _patch_connect(self, failures: list[Exception]) -> Iterator[list[str]]:
        """Connect raises ``failures`` in turn, then opens; yields each attempt's dbname."""
        real_connect, pending, attempts = self.psycopg.connect, list(failures), []

        def connect(*args, **kwargs):
            attempts.append(kwargs["dbname"])
            if pending:
                raise pending.pop(0)
            return real_connect(*args, **kwargs)

        with mock.patch.object(self.psycopg, "connect", connect):
            yield attempts

    def test_a_connect_attempt_that_times_out_once_opens_on_the_retry(self) -> None:
        self._use_database(self._TEMPLATE.FULL)
        timeout = self.psycopg.errors.ConnectionTimeout("connection timeout expired")

        with self._patch_connect([timeout]), self._connect() as conn:
            (dbname,) = conn.execute("SELECT current_database()").fetchone()

        self.assertEqual(dbname, self.dbname)


class AaOpenReadLivePgTest(_AaLivePgFixture):
    """The open-state read over the trial ledger."""

    def _insert_restart(self, start: int, fingerprint: dict | None, day: str) -> int:
        reason = "fingerprint-changed" if fingerprint else "fingerprint-unreadable"
        payload = {"start_id": start, "reason": reason, "fingerprint": fingerprint}
        return self._insert("aa-restart", payload, f"aa-restart:{start}:{day}")

    def _get_recorded_at(self, row_id: int) -> datetime:
        with self._connect() as conn:
            return conn.execute(
                "SELECT recorded_at FROM core.autoagent_trial_ledger WHERE id = %s",
                (row_id,),
            ).fetchone()[0]

    def test_the_read_takes_the_latest_start_its_closure_and_its_newest_fingerprint(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        first = self._insert_start({"a": "1"}, 0)
        self._insert_restart(first, {"a": "2"}, "2026-10-01")
        self._insert("aa-result", {"overall": "fail"}, f"aa-result:{first}")
        latest = self._insert_start({"a": "3"}, first)
        self.assertEqual(dc.aa_ledger._read_latest_aa_start()[:3], (latest, False, {"a": "3"}))

        self._insert_restart(latest, None, "2026-10-08")
        self.assertEqual(dc.aa_ledger._read_latest_aa_start()[:3], (latest, False, None))
        self._insert_restart(latest, {"a": "4"}, "2026-10-09")
        self.assertEqual(dc.aa_ledger._read_latest_aa_start()[:3], (latest, False, {"a": "4"}))
        self._insert("aa-result", {"overall": "pass"}, f"aa-result:{latest}")
        self.assertEqual(dc.aa_ledger._read_latest_aa_start()[:3], (latest, True, {"a": "4"}))

    def test_an_invalidation_closes_its_open_start(self) -> None:
        self._use_database(self._TEMPLATE.FULL)
        start = self._insert_start({"a": "1"}, 0)
        payload = {"start_id": start, "cause": "duplicate exposure"}
        self._insert("aa-invalidation", payload, f"aa-invalidation:{start}")

        self.assertEqual(dc.aa_ledger._read_latest_aa_start()[:2], (start, True))
        self.assertIsNone(dc._read_open_aa_start())

    def test_the_window_runs_from_the_newest_start_or_restart_under_the_frozen_duration(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        start = self._insert_start({"a": "1"}, 0)
        latest = dc.aa_ledger._read_latest_aa_start()
        self.assertEqual(
            (latest.window_start, latest.duration, latest.salt_id),
            (self._get_recorded_at(start), _DURATION, start),
        )

        restart = self._insert_restart(start, {"a": "2"}, "2026-10-08")
        latest = dc.aa_ledger._read_latest_aa_start()
        self.assertEqual(
            (latest.window_start, latest.salt_id),
            (self._get_recorded_at(restart), restart),
        )

    def test_the_extension_read_finds_only_the_current_window_s_extension_row(self) -> None:
        self._use_database(self._TEMPLATE.FULL)
        start = self._insert_start({"a": "1"}, 0)
        self.assertFalse(dc._read_aa_extension(dc.aa_ledger._read_latest_aa_start()))
        verdict = {"verdict": "relay"}
        self._insert("aa-instrument-verdict", verdict, f"aa-instrument-verdict:{start}")
        self.assertFalse(dc._read_aa_extension(dc.aa_ledger._read_latest_aa_start()))
        extension = {"verdict": "extend"}
        key = f"aa-instrument-verdict:{start}:extend:{start}"
        self._insert("aa-instrument-verdict", extension, key)
        self.assertTrue(dc._read_aa_extension(dc.aa_ledger._read_latest_aa_start()))

        # a restart opens a new window under a new salt, which may extend again
        self._insert_restart(start, {"a": "2"}, "2026-10-08")
        self.assertFalse(dc._read_aa_extension(dc.aa_ledger._read_latest_aa_start()))

    def test_the_verdict_days_read_finds_only_the_start_keyed_verdict_row(self) -> None:
        self._use_database(self._TEMPLATE.FULL)
        start = self._insert_start({"a": "1"}, 0)
        self.assertIsNone(dc._read_aa_verdict_days(start))
        extension = {"verdict": "extend", "window_days": 14}
        key = f"aa-instrument-verdict:{start}:extend:{start}"
        self._insert("aa-instrument-verdict", extension, key)
        self.assertIsNone(dc._read_aa_verdict_days(start))
        verdict = {"verdict": "r1-holds", "window_days": 28}
        self._insert("aa-instrument-verdict", verdict, f"aa-instrument-verdict:{start}")
        self.assertEqual(dc._read_aa_verdict_days(start), 28)

    def test_the_standing_read_gives_the_result_and_the_restart_that_opened_the_window(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        first = self._insert_start({"a": "1"}, 0)
        self._insert_restart(first, {"a": "2"}, "2026-10-01")
        self._insert("aa-result", {"overall": "fail"}, f"aa-result:{first}")
        start = self._insert_start({"a": "3"}, first)

        def read() -> tuple[str | None, str | None, str | None]:
            return dc.aa_ledger._read_aa_standing(dc.aa_ledger._read_latest_aa_start())

        # an earlier A/A's result and restart are not the latest start's
        self.assertEqual(read(), (None, None, None))
        self._insert_restart(start, None, "2026-10-08")
        self.assertEqual(read(), (None, "fingerprint-unreadable", f"aa-restart:{start}:2026-10-08"))
        self._insert_restart(start, {"a": "4"}, "2026-10-09")
        newest = (None, "fingerprint-changed", f"aa-restart:{start}:2026-10-09")
        self.assertEqual(read(), newest)
        self._insert("aa-result", {"overall": "void", "void": {}}, f"aa-result:{start}")
        self.assertEqual(read(), ("void", *newest[1:]))

    def test_the_reported_state_reads_an_invalidated_pass_as_closed_on_the_real_ledger(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        start = self._insert_start({"a": "1"}, 0)
        self._insert_restart(start, {"a": "2"}, "2026-10-09")
        self.assertEqual(dc.read_aa_progress(_CYCLE_DATE, self.agents_dir).state, "open")
        self._insert("aa-result", {"overall": "pass"}, f"aa-result:{start}")
        self.assertEqual(dc.read_aa_progress(_CYCLE_DATE, self.agents_dir).state, "passed")
        payload = {"start_id": start, "cause": "duplicate exposure"}
        self._insert("aa-invalidation", payload, f"aa-invalidation:{start}")

        progress = dc.read_aa_progress("2026-10-09", self.agents_dir)

        self.assertEqual(
            (
                progress.state,
                progress.reason,
                progress.start_id,
                progress.restart_reason,
                progress.restarted_on,
                progress.is_restarted_this_cycle,
            ),
            ("closed", "invalidated: duplicate exposure", start, "fingerprint-changed", "2026-10-09", True),
        )

    def test_an_empty_ledger_reads_no_start(self) -> None:
        self._use_database(self._TEMPLATE.FULL)
        self.assertIsNone(dc.aa_ledger._read_latest_aa_start())

    def test_a_schema_without_the_ledger_warns_on_the_read_and_writes_nothing(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.ABSENT)
        stderr_text = self._cycle()
        self.assertRegex(
            stderr_text,
            r"WARN: A/A harness — open state unreadable: UndefinedTable: "
            r".*core\.autoagent_trial_ledger",
        )


class AaInvalidationLivePgTest(_AaLivePgFixture):
    """The invalidation command over the trial ledger's real once-only insert."""

    def setUp(self) -> None:
        super().setUp()
        self._use_database(self._TEMPLATE.FULL)
        self._patch("_pg_write_trial_ledger_row", self._write)

    def _write(self, event, actor, payload, *, dedupe_key=None, **_columns) -> int:
        with self._connect() as conn:
            return conn.execute(
                "INSERT INTO core.autoagent_trial_ledger (event, actor, payload, dedupe_key)"
                " VALUES (%s, %s, %s::jsonb, %s) ON CONFLICT (dedupe_key) DO NOTHING",
                (event, actor, json.dumps(payload), dedupe_key),
            ).rowcount

    def _invalidate(
        self, start_id: int, causes: tuple[str, ...], flags: tuple[str, ...] = ()
    ) -> tuple[list[int], str]:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            codes = [
                dc._main(["--aa-invalidate", str(start_id), "--cause", cause, *flags])
                for cause in causes
            ]
        return codes, stderr.getvalue()

    def _get_invalidations(self) -> list[tuple]:
        with self._connect() as conn:
            return conn.execute(
                "SELECT payload, dedupe_key FROM core.autoagent_trial_ledger"
                " WHERE event = 'aa-invalidation'"
            ).fetchall()

    def test_a_start_is_invalidated_once_whatever_its_state(self) -> None:
        # one closed row: closure reads the aa-result key, never its pass/fail value
        rows = (
            (
                "the open start, confirmed",
                False,
                False,
                ("--confirm-open-aa",),
                "it was the open A/A, now closed irreversibly",
            ),
            ("a closed start, unconfirmed", True, False, (), "it reads as closed"),
            (
                "an older closed start beside a newer open one, unconfirmed",
                True,
                True,
                (),
                "it reads as closed",
            ),
        )
        for name, is_closed, has_newer_start, flags, first_line in rows:
            with self.subTest(name):
                self._use_database(self._TEMPLATE.FULL)
                start_id = self._insert_start({"a": "1"}, 0)
                if is_closed:
                    self._insert("aa-result", {"overall": "pass"}, f"aa-result:{start_id}")
                open_id = self._insert_start({"a": "2"}, start_id) if has_newer_start else None

                codes, stderr_text = self._invalidate(
                    start_id, ("duplicate exposure", "a later cause"), flags
                )

                self.assertEqual(codes, [0, 0])
                self.assertEqual(
                    self._get_invalidations(),
                    [
                        (
                            {"start_id": start_id, "cause": "duplicate exposure"},
                            f"aa-invalidation:{start_id}",
                        )
                    ],
                )
                self.assertIn(first_line, stderr_text)
                self.assertIn("already invalidated (cause: 'duplicate exposure')", stderr_text)
                open_start = dc._read_open_aa_start()
                self.assertEqual(None if open_start is None else open_start.id, open_id)

    def test_the_open_start_unconfirmed_is_refused_and_stays_open(self) -> None:
        start_id = self._insert_start({"a": "1"}, 0)

        codes, stderr_text = self._invalidate(start_id, ("duplicate exposure",))

        self.assertEqual(self._get_invalidations(), [])
        self.assertEqual(dc._read_open_aa_start().id, start_id)
        self.assertEqual(codes, [dc.ExitCode.AA_INVALIDATION_UNCONFIRMED])
        self.assertIn(
            f"--aa-invalidate refused: open-unconfirmed — A/A {start_id} is the running A/A",
            stderr_text,
        )
        self.assertIn("irreversibl", stderr_text)


class AaJoinCoverageReadLivePgTest(_AaLivePgFixture):
    """The join-coverage read over core.outcomes and core.spawn_manifest."""

    def test_join_coverage_counts_roster_outcomes_in_the_window_carrying_both_ids_that_join_a_spawn(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        inside, outside = _START + timedelta(days=1), _START - timedelta(days=1)
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO core.spawn_manifest (spool, line_offset, agent_id, agent_type,"
                " session_id, started_at, ctx_bytes, blocks)"
                " VALUES ('s.spool', 0, 'a1', 'glass-atrium-dev-python', 's1', %s, 1, '')",
                (inside,),
            )
            # distinct record_ts per row: outcomes_dedup is unique on (record_ts, agent, task_type)
            for index, (agent, record_ts, agent_id, session_id) in enumerate(
                (
                    ("glass-atrium-dev-python", inside, "a1", "s1"),  # joined
                    ("dev-python", inside, "a1", "s1"),  # joined, bare alias
                    ("glass-atrium-dev-python", inside, "a1", None),  # no session id
                    ("glass-atrium-dev-python", inside, "a9", "s1"),  # no spawn row
                    ("orchestrator", inside, "a1", "s1"),  # outside the roster
                    (
                        "glass-atrium-dev-python",
                        outside,
                        "a1",
                        "s1",
                    ),  # before the window
                )
            ):
                conn.execute(
                    "INSERT INTO core.outcomes (record_ts, agent, task_type, result, summary,"
                    " agent_id, session_id) VALUES (%s, %s, 'feature', 'done', 'x', %s, %s)",
                    (record_ts + timedelta(seconds=index), agent, agent_id, session_id),
                )

        counts = dc._read_aa_join_counts(
            ["glass-atrium-dev-python", "dev-python"],
            dc.AaWindow(_START, _START + timedelta(days=14), 14),
        )

        self.assertEqual(counts, (4, 2))


class AaSpawnUnitReadLivePgTest(_AaLivePgFixture):
    """The A/A consumers over the shared spawn read: one unit per agent_id, resumes folded in."""

    _SALT_ID = 7
    _HASH = hashlib.sha256(b"").hexdigest()

    def setUp(self) -> None:
        super().setUp()
        self._use_database(self._TEMPLATE.FULL)
        import _pg_learning_dualwrite as pgdw

        self._patch("_pg_read_spawn_facts", pgdw._read_spawn_facts)
        connect = functools.partial(get_connection, self.dbname, autocommit=True)
        patcher = mock.patch.object(
            pgdw, "psycopg", SimpleNamespace(connect=lambda *a, **k: connect())
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.offset = 0

    def _put_activations(self, agent_id: str, deliveries: list[bool]) -> None:
        arm = _get_arm(self._SALT_ID, agent_id)
        with self._connect() as conn:
            for index, is_delivered in enumerate(deliveries):
                self.offset += 1
                conn.execute(
                    "INSERT INTO core.spawn_manifest (spool, line_offset, agent_id, agent_type,"
                    " session_id, started_at, ctx_bytes, blocks, arm, salt_id, delivered,"
                    " delivered_hash) VALUES ('s.spool', %s, %s, 'glass-atrium-dev-python', 's1',"
                    " %s, 1, '', %s, %s, %s, %s)",
                    (
                        self.offset, agent_id, _START + timedelta(days=1, hours=index), arm,
                        self._SALT_ID, is_delivered, self._HASH if is_delivered else None,
                    ),
                )

    def _get_armed(self) -> dict[str, list[dc.ArmedSpawn]]:
        roster = frozenset(_ROSTER)
        spawns = dc._read_aa_spawns(roster, dc._get_roster_names(roster), _START, _NOW)
        return dc.get_aa_armed_spawns(spawns, self._SALT_ID)

    def _get_agent_ids(self, arm: int, count: int) -> list[str]:
        return [f"u{index}" for index in range(100) if _get_arm(self._SALT_ID, f"u{index}") == arm][:count]

    def test_a_resumed_agent_counts_once_in_the_armed_spawns(self) -> None:
        resumed, single = self._get_agent_ids(1, 2)
        self._put_activations(resumed, [True, True, True])
        self._put_activations(single, [True])

        armed = self._get_armed()

        self.assertEqual(
            sorted(item.spawn.agent_id for item in armed["glass-atrium-dev-python"]),
            sorted([resumed, single]),
        )

    def test_a_control_unit_with_any_delivered_activation_fails_the_delivery_criterion(
        self,
    ) -> None:
        rows = (
            ("no control activation delivered", [False, False], ("pass", 0)),
            ("one delivered resume activation", [False, True], ("fail", 1)),
        )
        (treated,) = self._get_agent_ids(1, 1)
        (control,) = self._get_agent_ids(0, 1)
        for name, deliveries, expected in rows:
            with self.subTest(name):
                self.setUp()
                self._put_activations(treated, [True, True])
                self._put_activations(control, deliveries)

                delivery = dc.get_aa_delivery_criterion(self._get_armed())

                self.assertEqual(
                    (delivery.verdict, delivery.detail["control_delivered"]), expected
                )
                self.assertEqual(
                    (delivery.detail["treatment"], delivery.detail["delivered"]), (1, 1)
                )


class AaSpoolCloseLivePgTest(_AaLivePgFixture):
    """The close-count writer and the sink's close read over core.autoagent_loop_events."""

    # Built by live-pg-ephemeral.bats up to the migration adding the count columns.
    _COUNT_ABSENT_TEMPLATE = "spool_close_counts_absent_tpl"

    def _write_close(
        self, event_ts: datetime, spool: str, lines_read: int, lines_without_row: int
    ) -> None:
        import _pg_dual_write_daemon as writer

        with mock.patch.object(writer, "_connect", self._connect):
            writer.write_autoagent_loop_event(
                event_ts=event_ts.isoformat(),
                agent="daemon-cycle",
                eval_result=dc.MANIFEST_SPOOL_CLOSED_EVAL_RESULT,
                changes_added=0,
                changes_removed=0,
                subject=spool,
                lines_read=lines_read,
                lines_without_row=lines_without_row,
            )

    def test_the_sink_reads_each_close_written_from_the_window_start_with_its_stored_counts(
        self,
    ) -> None:
        self._use_database(self._TEMPLATE.FULL)
        self._write_close(_START - timedelta(seconds=1), "before.spool", 9, 9)
        self._write_close(_START, "at.spool", 10, 1)
        # a close row written before the count columns existed
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO core.autoagent_loop_events (event_ts, agent, eval_result,"
                " changes_added, changes_removed, subject) VALUES (%s, 'daemon-cycle', %s, 0, 0,"
                " 'pre-column.spool')",
                (_START + timedelta(hours=1), dc.MANIFEST_SPOOL_CLOSED_EVAL_RESULT),
            )

        closes = dc._read_aa_spool_closes(_START)

        self.assertEqual(closes, {"at.spool": (10, 1), "pre-column.spool": (None, None)})

    def test_a_schema_without_the_count_columns_keeps_the_close_row_and_reads_as_absent(
        self,
    ) -> None:
        self._use_database(self._COUNT_ABSENT_TEMPLATE)
        stderr = io.StringIO()

        with contextlib.redirect_stderr(stderr):
            self._write_close(_START, "absent.spool", 10, 1)

        self.assertRegex(
            stderr.getvalue(), r"DEGRADED .*20261010000000_add_loop_event_spool_close_counts"
        )
        with self._connect() as conn:
            (subjects,) = conn.execute(
                "SELECT array_agg(subject) FROM core.autoagent_loop_events"
            ).fetchone()
        self.assertEqual(subjects, ["absent.spool"])
        self.assertIsNone(dc._read_aa_spool_closes(_START))


if __name__ == "__main__":
    unittest.main()
