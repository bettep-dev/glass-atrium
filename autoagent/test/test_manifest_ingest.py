"""Daemon-owned MANIFEST ingest: every hook MANIFEST line lands in core.spawn_manifest once.

``daemon_cycle.ingest_manifest_log`` renames the live log into a contract-named spool,
re-reads that spool on the next cycle and unlinks it only after its close row is stored;
(spool, line offset) is the only position. The unit classes run the real ingest over a
temp log root with an in-memory table standing in for the database boundary; the live
class runs the real writer SQL on the ephemeral cluster (``live-pg-ephemeral.bats``).

Run with either runner:
    python3 -m unittest autoagent.test.test_manifest_ingest -v
    uv run --with pytest pytest autoagent/test/test_manifest_ingest.py -v
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import uuid
from collections.abc import Callable
from datetime import datetime, timedelta, UTC
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_AUTOAGENT_DIR = _REPO_ROOT / "autoagent"
_HOOKS_DIR = _REPO_ROOT / "hooks"
_SCRIPTS_DIR = _REPO_ROOT / "scripts"
_HOOK_SH = _HOOKS_DIR / "inject-scope-rules.sh"

for _anchor in (
    _HOOKS_DIR,
    _AUTOAGENT_DIR,
    _SCRIPTS_DIR,
    _SCRIPTS_DIR / "test",
    Path(__file__).resolve().parent,
):
    if str(_anchor) not in sys.path:
        sys.path.insert(0, str(_anchor))

import _pg_stub_backend as stub  # noqa: E402 — anchors above
from _pg_seal import (  # noqa: E402 — anchors above
    get_connection,
    get_ephemeral_connection,
    get_seam_owner,
    put_install_config,
    seal_pg_reach,
    set_install_tree,
)

try:
    import daemon_cycle as dc

    _IMPORT_ERROR: Exception | None = None
except Exception as exc:  # noqa: BLE001 — an unimportable daemon skips, not errors
    dc = None  # type: ignore[assignment]
    _IMPORT_ERROR = exc

_CYCLE_1 = datetime(2026, 10, 5, 3, 0, 0, tzinfo=UTC)
_CYCLE_2 = datetime(2026, 10, 6, 3, 0, 0, tzinfo=UTC)
_CYCLE_3 = datetime(2026, 10, 7, 3, 0, 0, tzinfo=UTC)


def _get_line(
    agent_id: str = "a41f0c2e9b", session_id: str | None = "7c1b5a9e-3d42", exposure: str = ""
) -> str:
    """One hook MANIFEST line; session_id None = a line written before the session field.

    exposure "" = a line written before the canary exposure fields.
    """
    session_field = "" if session_id is None else f" session_id={session_id}"
    return (
        f"2026-10-05T17:00:00Z [inject-scope-rules] MANIFEST agent_id={agent_id}{session_field}"
        f" agent=glass-atrium-dev-python ctx_bytes=1166 digest=9f2c{exposure}"
        " blocks=emit,meter,budget-dev\n"
    )


_PLAIN_SHA256 = hashlib.sha256(b"plain").hexdigest()
# A treatment spawn the canary reached, as the hook writes it, and the row fields it parses to.
_TREATED = SimpleNamespace(
    EXPOSURE=f" arm=1 salt_id=4398046511107 delivered=1 delivered_hash={_PLAIN_SHA256}",
    FIELDS=(1, 4398046511107, True, _PLAIN_SHA256),
)
_CONTROL = SimpleNamespace(
    EXPOSURE=" arm=0 salt_id=3 delivered=0 delivered_hash=none", FIELDS=(0, 3, False, None)
)
_PRE_FIELD = (None, None, None, None)

# The A/A's empty canary text, its window and salt, and the roster the binding tests use.
_AA = SimpleNamespace(
    SHA256=hashlib.sha256(b"").hexdigest(),
    SALT="7",
    # recorded_at carries microseconds, a MANIFEST started_at whole seconds; off the minute
    WINDOW_START=datetime(2026, 10, 5, 12, 0, 37, 500_000, tzinfo=UTC),
    FIRST_SECOND="2026-10-05T12:00:37Z",
    LAST_SECOND_BEFORE="2026-10-05T12:00:36Z",
    IN_WINDOW="2026-10-05T17:00:00Z",
    BEFORE_WINDOW="2026-10-04T17:00:00Z",
)
_ROSTER = ("glass-atrium-dev-python", "glass-atrium-dev-shell", "glass-atrium-dev-node")
# The ledger event of a delivery bound to no trial (_pg_dual_write_daemon.TRIAL_LEDGER).
_UNBOUND = "canary-unbound-delivery"
_NO_TRIAL_RE = re.compile(r"WARN: manifest binding — (\S+) canary delivered with no open trial")
_PLACEHOLDER_RE = re.compile(r"%\((\w+)\)s")
# An open live trial of _ROSTER[0]: its pre-registration's commit, its start record and its canary.
_TRIAL_TEXT = "Prefer one table of named rows over near-duplicate tests."
_TRIAL = SimpleNamespace(
    SALT="9001",
    KEY="live-trial-9001",
    TEXT=_TRIAL_TEXT,
    SHA256=hashlib.sha256(_TRIAL_TEXT.encode("utf-8")).hexdigest(),
    PATTERN_ID=41,
    COMMIT=datetime(2026, 10, 5, 10, 0, 12, 250_000, tzinfo=UTC),
    START=datetime(2026, 10, 5, 12, 0, 37, 500_000, tzinfo=UTC),
    BEFORE_COMMIT="2026-10-05T10:00:11Z",
    BEFORE_START="2026-10-05T11:00:00Z",
    START_SECOND="2026-10-05T12:00:37Z",
)
_FILED_RE = re.compile(
    r"INFO: manifest binding — trial (\S+): (\d+) delivered row\(s\) of \S+ bound, (\d+) filed "
    r"at its start, (\d+) in no arm"
)
# (trial key, agent, delivered hash, spool, line, decision key) of each 'voided' WARN
_TRIAL_VOIDED_RE = re.compile(
    r"WARN: [a-z ]+ — trial (\S+) voided: (\S+)'s canary text (\S+) is not the pre-registered "
    r"one \((\S+) line (\d+), (\S+)\)"
)
# (area, trial key, agent, delivered hash) of each void the ledger refused
_TRIAL_VOID_REFUSED_RE = re.compile(
    r"WARN: ([a-z ]+) — trial (\S+) void not recorded: (\S+)'s canary text (\S+) is not the "
    r"pre-registered one .*; not held — the next trial stage reads its stored row again; no "
    r"canary is written or renewed for that trial at this cycle's trial stage$",
    re.MULTILINE,
)


def _get_delivery_line(
    agent: str, *, salt: str = _AA.SALT, text_sha256: str = _AA.SHA256, ts: str = _AA.IN_WINDOW
) -> str:
    """A treatment spawn the hook delivered a canary to, as its MANIFEST line."""
    return (
        f"{ts} [inject-scope-rules] MANIFEST agent_id=c5d8{agent[-4:]} session_id=7c1b5a9e-3d42"
        f" agent={agent} ctx_bytes=1166 digest=9f2c arm=1 salt_id={salt} delivered=1"
        f" delivered_hash={text_sha256} blocks=emit,meter,canary\n"
    )


_EXPOSURE_MIGRATION = "20261009000000_add_spawn_manifest_arm_fields"


class _UndefinedColumn(Exception):
    """A store fault of SQLSTATE 42703, as psycopg raises it on a schema without a column."""

    sqlstate = "42703"


def _get_other_hash_case() -> SimpleNamespace:
    """Two open trials as the ingest maps them — the second's ledger agent outside the hook's key
    form, its commit an hour after the first's — and one spool of named lines, each marked
    returned or left out by the stored-rows read."""
    python, shell_key = _ROSTER[0], "glass-atriumdevshell"
    shell_sha256 = hashlib.sha256(b"shell").hexdigest()
    shell_commit = _TRIAL.COMMIT + timedelta(hours=1)
    trials = {
        python: dc.TrialBinding(
            python, _TRIAL.KEY, _TRIAL.PATTERN_ID, _TRIAL.SHA256, _TRIAL.COMMIT, None
        ),
        shell_key: dc.TrialBinding(
            "glass-atrium/dev.shell", "live-trial-9002", 42, shell_sha256, shell_commit, None
        ),
    }
    lines = (
        (
            "another hash a second before the commit",
            _get_delivery_line(python, text_sha256=_PLAIN_SHA256, ts=_TRIAL.BEFORE_COMMIT),
            False,
        ),
        (
            "another hash in the commit's own second",
            _get_delivery_line(python, text_sha256=_PLAIN_SHA256, ts="2026-10-05T10:00:12Z"),
            True,
        ),
        ("the trial's own hash", _get_delivery_line(python, text_sha256=_TRIAL.SHA256), False),
        ("delivered with no hash", _get_delivery_line(python, text_sha256="none"), True),
        ("undelivered", _get_line(exposure=_CONTROL.EXPOSURE), False),
        ("written before the exposure fields", _get_line(), False),
        (
            "the key-form agent's row with the other trial's hash",
            _get_delivery_line(shell_key, text_sha256=_TRIAL.SHA256),
            True,
        ),
        (
            "the key-form agent's own hash",
            _get_delivery_line(shell_key, text_sha256=shell_sha256),
            False,
        ),
        (
            "after the first trial's commit, before its own trial's",
            _get_delivery_line(shell_key, text_sha256=_TRIAL.SHA256, ts="2026-10-05T10:30:00Z"),
            False,
        ),
        (
            "an agent with no open trial",
            _get_delivery_line(_ROSTER[2], text_sha256=_PLAIN_SHA256),
            False,
        ),
    )
    return SimpleNamespace(
        trials=trials,
        names=[name for name, _, _ in lines],
        text="".join(line for _, line, _ in lines),
        returned=[name for name, _, is_returned in lines if is_returned],
    )


class _SpawnManifestTable:
    """In-memory core.spawn_manifest: unique on (spool, line_offset), DO NOTHING on conflict."""

    def __init__(self) -> None:
        self.rows: dict[tuple[str, int], tuple[object, ...]] = {}
        self.is_insert_failing = False
        self.is_offsets_read_failing = False
        self.is_unreachable = False
        self.other_hash_read_fault: Exception | None = None

    def get_other_hash_rows(
        self, agents: list[str], floors: list[datetime], hashes: list[str | None]
    ) -> list[tuple[object, ...]]:
        """(spool, *row) in insert order: delivered, a given agent's, from that agent's floor,
        a hash other than that agent's — a row with no hash included."""
        if self.other_hash_read_fault is not None:
            raise self.other_hash_read_fault
        trials = dict(zip(agents, zip(floors, hashes, strict=True), strict=True))
        return [
            (spool, *row)
            for (spool, _), row in self.rows.items()
            if row.delivered
            and row.agent_type in trials
            and row.started_at >= trials[row.agent_type][0]
            and row.delivered_hash != trials[row.agent_type][1]
        ]

    def write(self, spool: str, rows: list[tuple[object, ...]]) -> int:
        if self.is_unreachable or self.is_insert_failing:
            raise RuntimeError('relation "core.spawn_manifest" does not exist')
        texts = [value for row in rows for value in row if isinstance(value, str)]
        if any("\x00" in text for text in texts):
            # psycopg's client-side text dumper refuses NUL → the spool's insert fails.
            raise ValueError("PostgreSQL text fields cannot contain NUL (0x00) bytes")
        for row in rows:
            self.rows.setdefault((spool, int(row[0])), row)
        return self.count(spool)

    def count(self, spool: str) -> int:
        return len(self.get_offsets(spool))

    def get_offsets(self, spool: str) -> frozenset[int]:
        if self.is_unreachable:
            raise RuntimeError("connection to server on socket failed")
        return frozenset(key[1] for key in self.rows if key[0] == spool)

    def get_offset_rows(self, spool: str) -> list[tuple[int]]:
        if self.is_offsets_read_failing:
            raise ConnectionError("server closed the connection unexpectedly")
        return [(offset,) for offset in sorted(self.get_offsets(spool))]


class _TrialLedger:
    """In-memory core.autoagent_trial_ledger: the open A/A, row events by id, the live
    pre-registrations, the rows written."""

    def __init__(self) -> None:
        self.latest: object = None
        self.event_by_id: dict[int, str] = {}
        self.fault: dict[str, Exception | None] = {"read": None, "salt": None, "trials": None}
        self.rows: list[tuple[str, dict[str, object], str]] = []
        self.writes: list[dict[str, object]] = []  # each landed write's whole call
        self.write_outcome: int | Exception = 1  # 0 = key taken or ledger absent
        self.trials: list[dict[str, object]] = []  # live pre-registrations, open or decided

    def get_decided_keys(self) -> set[str]:
        written = {
            key.removesuffix(":decision") for *_, key in self.rows if key.endswith(":decision")
        }
        return written | {str(trial["key"]) for trial in self.trials if trial["is_decided"]}

    def get_open_trials(self) -> list[dict[str, object]]:
        if (fault := self.fault["trials"]) is not None:
            raise fault
        decided = self.get_decided_keys()
        return [trial for trial in self.trials if trial["key"] not in decided]

    def get_binding_rows(self) -> list[tuple[object, ...]]:
        return [
            (
                trial["agent"],
                trial["key"],
                _TRIAL.PATTERN_ID,
                trial["sha256"],
                trial["recorded_at"],
                None if trial["started_at"] is None else trial["started_at"].isoformat(),
            )
            for trial in self.get_open_trials()
        ]

    def get_canary_rows(self) -> list[tuple[object, ...]]:
        return [
            (
                int(trial["salt"]),
                trial["agent"],
                trial["key"],
                _TRIAL.PATTERN_ID,
                {
                    "canary": {"text": trial["text"], "text_sha256": trial["sha256"]},
                    "horizon_days": 84,
                },
                trial["recorded_at"],
                trial["started_at"] is not None,
            )
            for trial in self.get_open_trials()
        ]

    def get_events(self) -> list[str]:
        return [row[0] for row in self.rows]

    def read_latest(self) -> object:
        if (fault := self.fault["read"]) is not None:
            raise fault
        return self.latest

    def get_salt_rows(self, events: list[str], ids: list[int]) -> list[tuple[object, ...]]:
        """(id, event, agent, canary hash, is decided) of each given id naming one of events."""
        if (fault := self.fault["salt"]) is not None:
            raise fault
        decided = self.get_decided_keys()
        preregistration = dc.pg_access.TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION
        trial_by_id = {int(trial["salt"]): trial for trial in self.trials}
        rows: list[tuple[object, ...]] = []
        for row_id in ids:
            if self.event_by_id.get(row_id) in events:
                rows.append((row_id, self.event_by_id[row_id], None, None, False))
            elif row_id in trial_by_id and preregistration in events:
                trial = trial_by_id[row_id]
                is_decided = trial["key"] in decided
                rows.append((row_id, preregistration, trial["agent"], trial["sha256"], is_decided))
        return rows

    def write(self, event: str, actor: str, payload: dict[str, object], **kwargs: object) -> int:
        if isinstance(self.write_outcome, Exception):
            raise self.write_outcome
        self.rows.append((event, payload, str(kwargs["dedupe_key"])))
        self.writes.append({"event": event, "actor": actor, "payload": payload, **kwargs})
        return self.write_outcome


class _Database:
    """The ``_pg_connect`` boundary of the ingest's own reads: each statement answered from the
    in-memory tables; a parameter dict psycopg would refuse is recorded in ``refused``."""

    def __init__(self, table: _SpawnManifestTable, ledger: _TrialLedger) -> None:
        self.table = table
        self.ledger = ledger
        self.refused: list[str] = []
        self.result: list[tuple[object, ...]] = []

    def connect(self) -> contextlib.nullcontext[_Database]:
        return contextlib.nullcontext(self)

    def cursor(self) -> contextlib.nullcontext[_Database]:
        return contextlib.nullcontext(self)

    def execute(self, statement: str, params: dict) -> None:
        refusal = _get_parameter_refusal(statement, params)
        if refusal is None and statement == dc.MANIFEST.STORED_OFFSETS_SQL:
            self.result = self.table.get_offset_rows(params["spool"])
        elif refusal is None and statement == dc.AA.SQL.SALT_ROWS:
            self.result = self.ledger.get_salt_rows(params["events"], params["ids"])
        elif refusal is None and statement == dc.LIVE_TRIAL.CANARY_SQL:
            self.result = self.ledger.get_canary_rows()
        elif refusal is None and statement == dc.LIVE_TRIAL.BINDING_SQL:
            self.result = self.ledger.get_binding_rows()
        elif refusal is None and statement == dc.LIVE_TRIAL.INVALIDATED_SQL:
            self.result = []  # no A/A start here is invalidated
        elif refusal is None and statement == dc.MANIFEST.OTHER_HASH_ROWS_SQL:
            self.result = self.table.get_other_hash_rows(**params)
        else:
            self.refused.append(refusal or f"statement outside the fake: {statement[:80]}")
            raise AssertionError(self.refused[-1])

    def fetchall(self) -> list[tuple[object, ...]]:
        return self.result


def _get_parameter_refusal(statement: str, params: dict | tuple) -> str | None:
    """Why psycopg would refuse ``params`` for ``statement``; None when every name binds. A
    positional statement here takes the live pre-registration event alone — the invalidated
    trials' read, that event around the invalidation event."""
    if isinstance(params, tuple):
        event = dc.pg_access.TRIAL_LEDGER.EVENT
        expected = (event.LIVE_PREREGISTRATION,)
        if statement == dc.LIVE_TRIAL.INVALIDATED_SQL:
            expected = (
                event.LIVE_PREREGISTRATION,
                event.AA_INVALIDATION,
                event.LIVE_PREREGISTRATION,
            )
        is_bound = statement.count("%s") == len(params) and params == expected
        return None if is_bound else f"parameters {params} ≠ {expected}: {statement[:60]}"
    names = set(_PLACEHOLDER_RE.findall(statement))
    if set(params) != names:
        return f"parameters {sorted(params)} ≠ placeholders {sorted(names)}: {statement[:60]}"
    # psycopg adapts a list to an array; a set or frozenset raises ProgrammingError
    sets = [n for n in names if f"ANY(%({n})s)" in statement and not isinstance(params[n], list)]
    return f"ANY() parameters {sorted(sets)} not a list: {statement[:60]}" if sets else None


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class _IngestCase(unittest.TestCase):
    """A temp log root, the seal, then the database seams replaced by one in-memory table."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base_root = Path(tmp.name)
        self.log_root = self.base_root / "logs"
        self.log_root.mkdir()
        self.live_log = self.log_root / dc.MANIFEST.LOG_NAME
        self.agents_dir = self.base_root / "agents"
        self.agents_dir.mkdir()
        for agent in _ROSTER:
            (self.agents_dir / f"{agent}.md").write_text("", encoding="utf-8")
        # The binding removes canary files: the data root stays inside the temp root.
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.base_root)})
        env.start()
        self.addCleanup(env.stop)
        self.canary_dir = self.base_root / "data" / "learning" / "canary"
        put_install_config(self.base_root, self.base_root)
        self.pg_reach = seal_pg_reach(self)
        self.table = _SpawnManifestTable()
        self.ledger = _TrialLedger()
        self.database = _Database(self.table, self.ledger)
        self.events: list[dict[str, object]] = []
        # After the seal, each over a seam it covers or a read only the sealed _pg_connect reaches.
        for name, value in (
            ("HAS_PG_LOOP_WRITE", True),
            ("_pg_connect", self.database.connect),  # the ingest's own reads run their SQL
            ("_pg_write_spawn_manifest", self.table.write),
            ("_pg_count_spawn_manifest", self.table.count),
            ("_pg_write_loop_event", self._record_event),
            ("_read_latest_aa_start", self.ledger.read_latest),  # SQL run by test_aa_harness.py
            ("_pg_write_trial_ledger_row", self.ledger.write),
            ("_INSTALL_ROOT", self.base_root),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # Armed loop flag → the void names TRIAL_LEDGER, unbound when psycopg is absent.
        ledger_names = mock.patch.object(
            dc.pg_access, "TRIAL_LEDGER", stub.get_trial_ledger(), create=not hasattr(dc.pg_access, "TRIAL_LEDGER")
        )
        ledger_names.start()
        self.addCleanup(ledger_names.stop)

    def _record_event(self, **args: object) -> int:
        self.events.append(args)
        return 0

    def _ingest(self, now: datetime) -> object:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            ingest = dc.ingest_manifest_log(self.live_log, now=now, agents_dir=self.agents_dir)
        self.stderr = stderr.getvalue()
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.database.refused, [])
        return ingest

    def _get_spools(self) -> list[Path]:
        return sorted(self.log_root.glob(f"{dc.MANIFEST.LOG_NAME}.*.spool"))

    def _append(self, path: Path, text: str) -> None:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(text)


class TestManifestRotation(_IngestCase):
    def test_a_line_appended_to_a_spool_after_its_first_ingest_lands_on_the_next_cycle(
        self,
    ) -> None:
        self._append(self.live_log, _get_line() * 2)
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self.assertFalse(self.live_log.exists(), "the live log was not renamed into a spool")
        self.assertEqual(self.table.count(spool.name), 2)

        self._append(spool, _get_line("late-append"))  # a hook descriptor opened before the rename
        self._append(self.live_log, _get_line("next-cycle"))
        ingest = self._ingest(_CYCLE_2)

        self.assertFalse(spool.exists(), "the re-read spool was not unlinked")
        self.assertEqual(self.table.count(spool.name), 3)
        self.assertEqual(len(self.table.rows), 4, "a line written across the rotation was lost")
        self.assertEqual(ingest.rotated_to, self._get_spools()[0].name)

    def test_an_ingested_line_keeps_its_exposure_fields_across_a_rotation(self) -> None:
        self._append(self.live_log, _get_line(exposure=_TREATED.EXPOSURE))
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(spool, _get_line("late-append", exposure=_CONTROL.EXPOSURE))
        self._ingest(_CYCLE_2)

        self.assertFalse(spool.exists(), "the re-read spool was not unlinked")
        stored = [row[7:] for _, row in sorted(self.table.rows.items())]
        self.assertEqual(stored, [_TREATED.FIELDS, _CONTROL.FIELDS])

    def test_an_unterminated_last_line_waits_for_the_re_read(self) -> None:
        self._append(self.live_log, _get_line() + _get_line("mid-write").rstrip("\n"))
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self.assertEqual(self.table.count(spool.name), 1)

        self._append(spool, "\n")
        self._ingest(_CYCLE_2)
        self.assertEqual(self.table.count(spool.name), 2)

    def test_a_crash_between_insert_and_unlink_re_ingests_without_a_duplicate_row(self) -> None:
        self._append(self.live_log, _get_line() * 2)
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()

        with mock.patch.object(Path, "unlink", side_effect=OSError("killed before unlink")):
            self._ingest(_CYCLE_2)
        self.assertTrue(spool.exists())
        self._ingest(_CYCLE_3)

        self.assertFalse(spool.exists())
        self.assertEqual(len(self.table.rows), 2)

    def test_unknown_ids_give_one_row_each_with_null_agent_and_session_ids(self) -> None:
        self._append(
            self.live_log,
            _get_line("unknown", "unknown") + _get_line("unknown", None) + _get_line("a41f0c2e9b"),
        )
        self._ingest(_CYCLE_1)

        stored = [(row[1], row[3]) for _, row in sorted(self.table.rows.items())]
        self.assertEqual(stored, [(None, None), (None, None), ("a41f0c2e9b", "7c1b5a9e-3d42")])

    def test_a_released_hook_line_with_lesson_fields_gives_one_row_with_its_fields(
        self,
    ) -> None:
        # Shape written by the v1.0.1 hook: lesson fields between digest= and blocks=.
        self._append(
            self.live_log,
            "2026-01-14T09:41:23Z [inject-scope-rules] MANIFEST"
            " agent_id=a5e0c1d2b3f4a6978 agent=glass-atrium-qa-code-reviewer"
            " ctx_bytes=3081 digest=b1c2d3e4f5a60718"
            " lessons=ctm:review/when-a-change-adds-s@5,"
            "epm:review/when-a-baseline-snap@5 lesson_truncated=1"
            " blocks=emit:/Users/dev/.glass-atrium/hooks/inject-scope-rules.sh"
            ";lesson:/Users/dev/.glass-atrium/data/lessons.json\n",
        )
        self._ingest(_CYCLE_1)

        self.assertEqual(
            list(self.table.rows.values()),
            [
                (
                    0,
                    "a5e0c1d2b3f4a6978",
                    "glass-atrium-qa-code-reviewer",
                    None,
                    datetime(2026, 1, 14, 9, 41, 23, tzinfo=UTC),
                    3081,
                    "emit:/Users/dev/.glass-atrium/hooks/inject-scope-rules.sh"
                    ";lesson:/Users/dev/.glass-atrium/data/lessons.json",
                    *_PRE_FIELD,
                )
            ],
        )

    def test_an_insert_failure_keeps_the_spool_and_skips_the_rename(self) -> None:
        self._append(self.live_log, _get_line())
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))

        self.table.is_insert_failing = True
        ingest = self._ingest(_CYCLE_2)
        self.assertEqual(
            self._get_spools(), [spool], "a spool was unlinked before its re-read committed"
        )
        self.assertTrue(self.live_log.exists(), "the live log was renamed past a pending spool")
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)
        self.assertIn(f"spool {spool.name} kept", self.stderr)

    def test_the_cycle_after_an_insert_failure_consumes_the_kept_spool_and_the_live_log(
        self,
    ) -> None:
        self._append(self.live_log, _get_line())
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))
        self.table.is_insert_failing = True
        self._ingest(_CYCLE_2)
        self.table.is_insert_failing = False

        self._ingest(_CYCLE_3)

        self.assertFalse(spool.exists(), "the lock or the spool stayed held after a failed cycle")
        self.assertFalse(self.live_log.exists())

    def test_a_failed_rotation_keeps_the_closed_spool_record_and_names_the_rotation(
        self,
    ) -> None:
        self._append(self.live_log, _get_line())
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))

        removed = FileNotFoundError("live log removed by the hook backstop")
        with mock.patch.object(Path, "rename", side_effect=removed):
            ingest = self._ingest(_CYCLE_2)

        self.assertEqual([close.spool for close in ingest.closed], [spool.name])
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)
        self.assertIn("rotation", ingest.status)
        self.assertIn(f"live log {self.live_log.name} not rotated", self.stderr)
        self.assertNotIn("ingest lock", self.stderr)

    def test_pg_unreachable_leaves_the_log_root_untouched(self) -> None:
        self._append(self.live_log, _get_line())
        self.table.is_unreachable = True

        ingest = self._ingest(_CYCLE_1)

        self.assertEqual([p.name for p in self.log_root.iterdir()], [dc.MANIFEST.LOG_NAME])
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)
        self.assertIn("WARN: manifest ingest skipped", self.stderr)

    def test_a_cycle_without_the_pg_write_layer_leaves_a_pending_spool_in_place(self) -> None:
        self._append(self.live_log, _get_line())
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))

        with mock.patch.object(dc.pg_access, "HAS_PG_LOOP_WRITE", False):
            ingest = self._ingest(_CYCLE_2)

        self.assertEqual(self._get_spools(), [spool])
        self.assertTrue(self.live_log.exists(), "the live log was renamed past a pending spool")
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)

    def test_a_held_lock_skips_the_ingest_and_unlinks_nothing(self) -> None:
        self._append(self.live_log, _get_line())
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))
        before = dict(self.table.rows)

        with dc.get_manifest_ingest_lock_path(self.live_log).open("a", encoding="utf-8") as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)  # the concurrent cycle
            ingest = self._ingest(_CYCLE_2)

        self.assertTrue(spool.exists(), "the non-holder unlinked a spool")
        self.assertTrue(self.live_log.exists(), "the non-holder renamed the live log")
        self.assertEqual(self.table.rows, before)
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)
        self.assertIn("held by another cycle", self.stderr)


class _DeliveryCase(_IngestCase):
    """An open A/A, open live trials and canary files over one ingest and one trial stage."""

    cycle = _CYCLE_1

    def setUp(self) -> None:
        super().setUp()
        # every trial here is trusted: the owner-approval and sealed pre-registration gate is
        # held by test_shadow_engine's TrialTrustTest
        trust = mock.patch.object(dc, "get_trial_trust_refusal", lambda trial: None)
        trust.start()
        self.addCleanup(trust.stop)

    def _open_aa(self) -> None:
        self.ledger.latest = dc.AaStart(
            int(_AA.SALT), False, {}, _AA.WINDOW_START, {}, int(_AA.SALT)
        )

    def _put_canaries(self, agents: tuple[str, ...] = _ROSTER) -> None:
        self.canary_dir.mkdir(parents=True, exist_ok=True)
        for agent in agents:
            (self.canary_dir / f"{agent}.json").write_text("{}", encoding="utf-8")

    def _get_canaries(self) -> list[str]:
        return sorted(path.stem for path in self.canary_dir.glob("*.json"))

    def _get_no_trial_agents(self) -> list[str]:
        return _NO_TRIAL_RE.findall(self.stderr)

    def _open_trial(
        self,
        agent: str = _ROSTER[0],
        *,
        salt: str = _TRIAL.SALT,
        text: str = _TRIAL.TEXT,
        started_at: datetime | None = _TRIAL.START,
        is_decided: bool = False,
    ) -> str:
        """A live pre-registration of agent, committed at _TRIAL.COMMIT; returns its canary hash."""
        sha256 = hashlib.sha256(text.encode("utf-8")).hexdigest()
        self.ledger.trials.append(
            {
                "salt": salt,
                "agent": agent,
                "key": f"live-trial-{salt}",
                "text": text,
                "sha256": sha256,
                "recorded_at": _TRIAL.COMMIT,
                "started_at": started_at,
                "is_decided": is_decided,
            }
        )
        return sha256

    def _use_log_dir(self, hour: int) -> None:
        """A fresh log root, ledger and spool name per table row, so no row re-reads another's."""
        self.cycle = _CYCLE_1 + timedelta(hours=hour)
        self.log_root = self.base_root / f"logs-{hour}"
        self.log_root.mkdir()
        self.live_log = self.log_root / dc.MANIFEST.LOG_NAME
        self.ledger.rows.clear()
        self.ledger.writes.clear()
        self.ledger.trials.clear()

    def _get_report_entries(self) -> list[Path]:
        """Every entry under the data root's daemon-reports: the trial leg keeps no record there."""
        return sorted(dc.ga_paths.get_data_root().joinpath("daemon-reports").rglob("*"))

    def _run_trial_stage(self) -> str:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            dc.run_trial_stage()
        self.assertEqual(self.pg_reach, [])
        self.assertEqual(self.database.refused, [])
        return stderr.getvalue()

    def _ingest_trial_rows(self, *rows: dict[str, str]) -> str:
        """Every roster canary, then one ingest of a delivery line per row; returns the spool."""
        self._put_canaries()
        lines = [
            _get_delivery_line(
                row.get("agent", _ROSTER[0]),
                salt=row.get("salt", _TRIAL.SALT),
                text_sha256=row.get("text_sha256", _TRIAL.SHA256),
                ts=row.get("ts", _AA.IN_WINDOW),
            )
            for row in rows
        ]
        self._append(self.live_log, "".join(lines))
        self._ingest(self.cycle)
        return self._get_spools()[-1].name


class TestManifestDeliveryBinding(_DeliveryCase):
    """Each delivered row binds once, at the ingest that first stores it (Read-side binding)."""

    def test_a_delivery_of_the_open_trial_s_canary_binds_to_it_and_keeps_its_file(self) -> None:
        self._open_trial()
        self._ingest_trial_rows({})

        self.assertEqual(self.ledger.rows, [])
        self.assertEqual(self._get_canaries(), sorted(_ROSTER))
        self.assertEqual(self._get_no_trial_agents(), [])
        self.assertEqual(_FILED_RE.findall(self.stderr), [(_TRIAL.KEY, "1", "1", "0")])

    def test_a_foreign_hash_voids_the_open_trial_through_its_decision_row_by_name(self) -> None:
        self._open_trial()
        spool = self._ingest_trial_rows({"text_sha256": _PLAIN_SHA256})

        (write,) = self.ledger.writes
        self.assertEqual(
            (write["event"], write["actor"], write["dedupe_key"]),
            (
                dc.pg_access.TRIAL_LEDGER.EVENT.LIVE_DECISION,
                dc.pg_access.TRIAL_LEDGER.ACTOR.LIVE,
                f"{_TRIAL.KEY}:decision",
            ),
        )
        self.assertEqual(self._get_canaries(), sorted(_ROSTER[1:]))
        self.assertEqual(
            _TRIAL_VOIDED_RE.findall(self.stderr),
            [(_TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256, spool, "0", f"{_TRIAL.KEY}:decision")],
        )
        self.assertEqual(self._get_no_trial_agents(), [])

    def test_the_foreign_hash_decision_row_carries_the_void_s_three_keys(self) -> None:
        self._open_trial()
        self._ingest_trial_rows({"text_sha256": _PLAIN_SHA256})

        (write,) = self.ledger.writes
        self.assertEqual(
            {key: write[key] for key in ("trial_key", "agent", "learning_pattern_id")},
            {
                "trial_key": _TRIAL.KEY,
                "agent": _ROSTER[0],
                "learning_pattern_id": _TRIAL.PATTERN_ID,
            },
        )
        self.assertEqual(
            write["payload"],
            {
                "void": {
                    "reason": "foreign-canary-hash",
                    "agent": _ROSTER[0],
                    "text_sha256": _PLAIN_SHA256,
                }
            },
        )

    def test_foreign_rows_of_one_trial_in_one_ingest_void_it_once(self) -> None:
        self._open_trial()
        self._ingest_trial_rows({"text_sha256": _PLAIN_SHA256}, {"text_sha256": _AA.SHA256})

        self.assertEqual(len(self.ledger.writes), 1)
        self.assertEqual(len(_TRIAL_VOIDED_RE.findall(self.stderr)), 1)
        self.assertEqual(_TRIAL_VOID_REFUSED_RE.findall(self.stderr), [])

    def test_a_foreign_hash_void_the_ledger_takes_no_row_for_is_logged_unwritten(self) -> None:
        self._open_trial()
        self.ledger.write_outcome = 0
        self._ingest_trial_rows({"text_sha256": _PLAIN_SHA256})

        self.assertEqual(_TRIAL_VOIDED_RE.findall(self.stderr), [])
        self.assertIn(
            f"INFO: manifest binding — trial {_TRIAL.KEY}: no foreign-hash void written "
            "(already decided or the ledger absent)",
            self.stderr,
        )

    def test_an_agent_without_an_open_trial_keeps_the_a_a_leg_and_the_no_trial_branch(
        self,
    ) -> None:
        # name, A/A open, (ledger events, agents warned as no-trial)
        rows = (
            ("no open A/A", False, ([_UNBOUND], [_ROSTER[0]])),
            ("an open A/A", True, (["aa-result"], [])),
        )
        for hour, (name, is_aa_open, expected) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.ledger.latest = None
                if is_aa_open:
                    self._open_aa()
                self._open_trial(_ROSTER[1])
                self._ingest_trial_rows({"salt": "3", "text_sha256": _PLAIN_SHA256})

                observed = (self.ledger.get_events(), self._get_no_trial_agents())
                self.assertEqual(observed, expected, name)
                self.assertNotIn(_ROSTER[0], self._get_canaries(), name)

    def test_a_bound_row_is_filed_at_the_start_only_from_the_start_s_own_second(self) -> None:
        # name, the start record's instant (None = its write faulted), the row's start, filing
        rows = (
            ("a delivery in the start's own second", _TRIAL.START, _TRIAL.START_SECOND, ("1", "0")),
            ("a delivery after the start record's fault", None, _AA.IN_WINDOW, ("0", "1")),
            (
                "a delivery after the commit, before the start",
                _TRIAL.START,
                _TRIAL.BEFORE_START,
                ("0", "1"),
            ),
        )
        for hour, (name, started_at, ts, (filed, unfiled)) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self._open_trial(started_at=started_at)
                self._ingest_trial_rows({"ts": ts})

                self.assertEqual(self.ledger.rows, [], name)
                self.assertEqual(self._get_canaries(), sorted(_ROSTER), name)
                filing = _FILED_RE.findall(self.stderr)
                self.assertEqual(filing, [(_TRIAL.KEY, "1", filed, unfiled)], name)

    def test_a_racing_row_leaves_the_open_trial_open_unless_it_names_another_agents_trial(self) -> None:
        events = dc.pg_access.TRIAL_LEDGER.EVENT
        own_sha256 = hashlib.sha256(b"an earlier trial of the agent").hexdigest()
        other_sha256 = hashlib.sha256(b"a trial of another agent").hexdigest()
        # name, the row's salt, its hash, whether the open trial is voided
        rows = (
            ("the A/A text on an aa-start salt", _AA.SALT, _AA.SHA256, False),
            ("the A/A text on an aa-restart salt", "8", _AA.SHA256, False),
            ("its own decided pre-registration's salt and hash", "8800", own_sha256, False),
            (
                "another agent's decided pre-registration's salt and hash",
                "8801",
                other_sha256,
                True,
            ),
        )
        for hour, (name, salt, text_sha256, is_voided) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.ledger.event_by_id = {int(_AA.SALT): events.AA_START, 8: events.AA_RESTART}
                self._open_trial()
                self._open_trial(salt="8800", text="an earlier trial of the agent", is_decided=True)
                self._open_trial(
                    _ROSTER[1], salt="8801", text="a trial of another agent", is_decided=True
                )
                self._ingest_trial_rows({"salt": salt, "text_sha256": text_sha256})

                voided = [key for *_, key in self.ledger.rows]
                self.assertEqual(voided, [f"{_TRIAL.KEY}:decision"] if is_voided else [], name)
                self.assertEqual(_ROSTER[0] in self._get_canaries(), not is_voided, name)
                self.assertEqual(self._get_no_trial_agents(), [], name)

    def test_a_row_started_before_the_commit_never_voids_the_open_trial_nor_removes_its_file(
        self,
    ) -> None:
        self._open_trial()
        self._ingest_trial_rows(
            {"salt": "3", "text_sha256": _PLAIN_SHA256, "ts": _TRIAL.BEFORE_COMMIT}
        )

        self.assertEqual(self.ledger.get_events(), [_UNBOUND])
        self.assertEqual(self._get_no_trial_agents(), [_ROSTER[0]])
        self.assertEqual(self._get_canaries(), sorted(_ROSTER))

    def test_each_delivered_row_binds_once_at_the_ingest_that_first_stores_it(self) -> None:
        first, racing = _ROSTER[:2]  # racing: appended to the spool right after cycle 1
        # name, the faulted (read, cycle index), per cycle: (agents bound, spools left)
        rows = (
            ("no fault", None, (([first], 1), ([racing], 0), ([], 0))),
            (
                "an insert fault on the first read",
                ("insert", 0),
                (([], 1), ([first, racing], 0), ([], 0)),
            ),
            (
                "an insert fault on the final re-read",
                ("insert", 1),
                (([first], 1), ([], 1), ([racing], 0)),
            ),
            (
                "an offsets-read fault on the final re-read",
                ("offsets", 1),
                (([first], 1), ([], 1), ([racing], 0)),
            ),
        )
        for hour, (name, fault, cycles) in enumerate(rows):
            with self.subTest(name):
                self.log_root = self.base_root / f"logs-{hour}"  # spools stay per row
                self.log_root.mkdir()
                self.live_log = self.log_root / dc.MANIFEST.LOG_NAME
                self._append(self.live_log, _get_delivery_line(first, salt="3"))
                for index, expected in enumerate(cycles):
                    self.table.is_insert_failing = fault == ("insert", index)
                    self.table.is_offsets_read_failing = fault == ("offsets", index)
                    self._ingest(_CYCLE_1 + timedelta(days=index, hours=hour))

                    bound = (self._get_no_trial_agents(), len(self._get_spools()))
                    self.assertEqual(bound, expected, f"{name}: cycle {index + 1}")
                    if index == 0:
                        self._append(self._get_spools()[0], _get_delivery_line(racing, salt="3"))

    def test_only_the_declared_install_probes_rotates_binds_and_deletes(self) -> None:
        events = stub.get_trial_ledger().EVENT
        void = (False, [events.AA_RESULT], [])
        unbound = (False, [events.CANARY_UNBOUND_DELIVERY], sorted(_ROSTER[1:]))
        untouched = (True, [], sorted(_ROSTER))
        # name, declared root (None = no rendered config), A/A open, (live log kept, rows, canaries)
        rows = (
            ("in-window, the declared install", self.base_root, True, void),
            ("out-of-window, the declared install", self.base_root, False, unbound),
            ("in-window, no rendered config", None, True, untouched),
            ("out-of-window, no rendered config", None, False, untouched),
            ("in-window, a config declaring another root", self.log_root, True, untouched),
            ("out-of-window, a config declaring another root", self.log_root, False, untouched),
        )
        for hour, (name, declared, is_open, expected) in enumerate(rows):
            with self.subTest(name):
                self._put_binding_case(f"logs-{hour}", declared, is_open=is_open)
                count = mock.Mock(wraps=self.table.count)
                with mock.patch.object(dc.pg_access, "_pg_count_spawn_manifest", count):
                    self._ingest(_CYCLE_1 + timedelta(hours=hour))

                observed = (self.live_log.exists(), self.ledger.get_events(), self._get_canaries())
                self.assertEqual(observed, expected)
                self.assertEqual(count.called, declared == self.base_root)

    def _put_binding_case(self, log_dir: str, declared: Path | None, *, is_open: bool) -> None:
        """A live log holding one foreign-hash delivery, every roster canary, an A/A open or not."""
        self.log_root = self.base_root / log_dir
        self.log_root.mkdir()
        self.live_log = self.log_root / dc.MANIFEST.LOG_NAME
        self._append(self.live_log, _get_delivery_line(_ROSTER[0], text_sha256=_PLAIN_SHA256))
        self.ledger.rows.clear()
        self.ledger.latest = None
        if is_open:
            self._open_aa()
        self._put_canaries()
        (self.base_root / "config.toml").unlink(missing_ok=True)
        if declared is not None:
            put_install_config(self.base_root, declared)

    def test_the_a_a_last_day_deliveries_never_read_as_no_trial_after_its_result(self) -> None:
        self._open_aa()
        self.ledger.event_by_id = {int(_AA.SALT): dc.pg_access.TRIAL_LEDGER.EVENT.AA_START}
        self._put_canaries()
        last_day = _get_delivery_line(_ROSTER[0]) + _get_delivery_line(_ROSTER[1])
        self._append(self.live_log, last_day)
        self._ingest(_CYCLE_1)
        self.ledger.latest = None  # the result landed after the ingest

        (spool,) = self._get_spools()
        self._append(spool, _get_delivery_line(_ROSTER[2], text_sha256=_PLAIN_SHA256))
        self._ingest(_CYCLE_2)

        self.assertEqual(self._get_no_trial_agents(), [_ROSTER[2]])
        self.assertEqual(self._get_canaries(), sorted(_ROSTER[:2]))
        self.assertEqual(self.ledger.get_events(), [_UNBOUND])

    def test_a_foreign_hash_row_outside_the_open_a_a_s_binding_never_voids_it(self) -> None:
        self._open_aa()
        rows = (
            (
                "a roster row in the last second before the window",
                _ROSTER[0],
                _AA.LAST_SECOND_BEFORE,
            ),
            ("a non-roster row inside the window", "glass-atrium-dev-react", _AA.IN_WINDOW),
        )
        for hour, (name, agent, ts) in enumerate(rows):
            with self.subTest(name):
                self.ledger.rows.clear()
                self._put_canaries()
                self._append(
                    self.live_log,
                    _get_delivery_line(agent, salt="3", text_sha256=_PLAIN_SHA256, ts=ts),
                )
                self._ingest(_CYCLE_1 + timedelta(hours=hour))

                self.assertEqual(
                    self.ledger.get_events(), [_UNBOUND], f"{name}: the open A/A was voided"
                )
                self.assertEqual(self._get_no_trial_agents(), [agent], name)
                self.assertEqual(self._get_canaries(), sorted(set(_ROSTER) - {agent}), name)

    def test_a_foreign_text_in_the_window_voids_whatever_salt_it_carries(self) -> None:
        self._open_aa()
        rows = (("the A/A's own salt", _AA.SALT), ("a forged salt", "3"), ("no salt", "none"))
        for hour, (name, salt) in enumerate(rows):
            with self.subTest(name):
                self.ledger.rows.clear()
                self._put_canaries()
                self._append(
                    self.live_log,
                    _get_delivery_line(_ROSTER[0], salt=salt, text_sha256=_PLAIN_SHA256),
                )
                self._ingest(_CYCLE_1 + timedelta(hours=hour))

                ((event, payload, dedupe_key),) = self.ledger.rows
                self.assertEqual(
                    (event, dedupe_key), ("aa-result", f"aa-result:{_AA.SALT}"), name
                )
                self.assertEqual(payload["overall"], "void", name)
                self.assertEqual(
                    payload["void"],
                    {
                        "reason": "foreign-canary-hash",
                        "agent": _ROSTER[0],
                        "text_sha256": _PLAIN_SHA256,
                    },
                    name,
                )
                self.assertEqual(self._get_canaries(), [], name)

    def test_a_foreign_text_delivered_in_the_window_s_first_second_voids_it(self) -> None:
        self._open_aa()
        self._put_canaries()
        self._append(
            self.live_log,
            _get_delivery_line(_ROSTER[0], text_sha256=_PLAIN_SHA256, ts=_AA.FIRST_SECOND),
        )
        self._ingest(_CYCLE_1)

        self.assertEqual([row[0] for row in self.ledger.rows], ["aa-result"])
        self.assertEqual(self._get_no_trial_agents(), [])
        self.assertEqual(self._get_canaries(), [])

    def test_foreign_texts_in_one_ingest_void_the_a_a_once(self) -> None:
        self._open_aa()
        self._put_canaries()
        lines = [_get_delivery_line(agent, text_sha256=_PLAIN_SHA256) for agent in _ROSTER[:2]]
        self._append(self.live_log, "".join(lines))
        self._ingest(_CYCLE_1)

        ((event, payload, _),) = self.ledger.rows
        self.assertEqual((event, payload["void"]["agent"]), ("aa-result", _ROSTER[0]))
        self.assertEqual(self._get_canaries(), [])

    def test_a_void_the_ledger_refuses_at_ingest_lands_at_the_aa_stage_before_any_renewal(
        self,
    ) -> None:
        self._open_aa()
        self._put_canaries()
        self.ledger.write_outcome = ConnectionError("server closed the connection")
        self._append(self.live_log, _get_delivery_line(_ROSTER[0], text_sha256=_PLAIN_SHA256))
        self._ingest(_CYCLE_1)
        self.ledger.write_outcome = 1
        # an install root with no manifest: a stage that goes on past the void restarts the A/A
        with contextlib.redirect_stderr(io.StringIO()):
            dc.run_aa_stage("2026-10-05", agents_dir=self.agents_dir)

        ((event, payload, dedupe_key),) = self.ledger.rows
        self.assertEqual((event, dedupe_key), ("aa-result", f"aa-result:{_AA.SALT}"))
        self.assertEqual(
            payload["void"],
            {"reason": "foreign-canary-hash", "agent": _ROSTER[0], "text_sha256": _PLAIN_SHA256},
        )
        self.assertEqual(self._get_canaries(), [])
        self.assertEqual(self.pg_reach, [])

    def test_an_in_window_control_arm_line_binds_to_no_trial(self) -> None:
        self._open_aa()
        control = _get_line(exposure=_CONTROL.EXPOSURE)  # a roster agent, inside the window
        # name, the spool's first read, the line appended before its final re-read
        rows = (("the first read", control, ""), ("a final re-read", _get_line(), control))
        for hour, (name, first_read, appended) in enumerate(rows):
            with self.subTest(name):
                self.log_root = self.base_root / f"logs-{hour}"  # spools stay per row
                self.log_root.mkdir()
                self.live_log = self.log_root / dc.MANIFEST.LOG_NAME
                self.ledger.rows.clear()
                self._put_canaries()
                self._append(self.live_log, first_read)
                self._ingest(_CYCLE_1 + timedelta(hours=hour))
                self._append(self._get_spools()[0], appended)
                self._ingest(_CYCLE_2 + timedelta(hours=hour))

                self.assertEqual(self.ledger.rows, [], f"{name}: the open A/A was voided")
                self.assertEqual(self._get_no_trial_agents(), [], name)
                self.assertEqual(self._get_canaries(), sorted(_ROSTER), name)

    def test_with_no_open_trial_only_a_racing_row_escapes_the_unbound_row_and_the_removal(
        self,
    ) -> None:
        events = dc.pg_access.TRIAL_LEDGER.EVENT
        own_sha256 = hashlib.sha256(b"an earlier trial of the agent").hexdigest()
        other_sha256 = hashlib.sha256(b"a trial of another agent").hexdigest()
        # name, the row's salt, its hash, whether it is unbound (row, WARN, file removed)
        rows = (
            ("the A/A's racing row: its salt and its text", _AA.SALT, _AA.SHA256, False),
            ("the A/A text on a salt no A/A row has", "3", _AA.SHA256, True),
            ("an A/A salt with a foreign text", _AA.SALT, _PLAIN_SHA256, True),
            ("its own decided pre-registration's salt and hash", "8800", own_sha256, False),
            ("its own decided pre-registration's salt, another hash", "8800", _PLAIN_SHA256, True),
            ("that hash on a salt naming no decided pre-registration", "3", own_sha256, True),
            (
                "another agent's decided pre-registration's salt and hash",
                "8801",
                other_sha256,
                True,
            ),
        )
        for hour, (name, salt, text_sha256, is_unbound) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                # the A/A closed or restarted since; both pre-registrations decided since
                self.ledger.event_by_id = {int(_AA.SALT): events.AA_RESTART}
                self._open_trial(salt="8800", text="an earlier trial of the agent", is_decided=True)
                self._open_trial(
                    _ROSTER[1], salt="8801", text="a trial of another agent", is_decided=True
                )
                self._ingest_trial_rows({"salt": salt, "text_sha256": text_sha256})

                self.assertEqual(self.ledger.get_events(), [_UNBOUND] if is_unbound else [], name)
                self.assertEqual(self._get_no_trial_agents(), [_ROSTER[0]] if is_unbound else [])
                self.assertEqual(_ROSTER[0] in self._get_canaries(), not is_unbound, name)

    def test_a_no_trial_delivery_never_removes_a_file_through_a_symlinked_canary_directory(
        self,
    ) -> None:
        outside = self.base_root / "outside"
        outside.mkdir()
        target = outside / f"{_ROSTER[0]}.json"
        target.write_text("{}", encoding="utf-8")
        self.canary_dir.parent.mkdir(parents=True, exist_ok=True)
        self.canary_dir.symlink_to(outside, target_is_directory=True)
        self._append(self.live_log, _get_delivery_line(_ROSTER[0], salt="3"))

        self._ingest(_CYCLE_1)

        self.assertEqual(self._get_no_trial_agents(), [_ROSTER[0]], "the removal was reached")
        self.assertTrue(target.exists(), "a file outside the canary directory was removed")
        self.assertIn(
            f"canary directory not a real directory: {self.canary_dir} is a symlink or not a "
            "directory",
            self.stderr,
        )

    def test_a_removal_fault_at_the_manifest_binding_is_named_under_the_manifest_binding_label(
        self,
    ) -> None:
        unlink = os.unlink
        path = dc._get_canary_path(_ROSTER[0])

        def _refuse_canary(name: object, *, dir_fd: int | None = None) -> None:
            if name == path.name:
                raise PermissionError(13, "Permission denied", name)
            unlink(name, dir_fd=dir_fd)

        # name, whether the agent holds an open trial, the delivered row
        rows = (
            ("the no-open-trial delivery's removal", False, {"salt": "3"}),
            ("the voided trial's removal", True, {"text_sha256": _PLAIN_SHA256}),
        )
        fault = f"canary {path} not removed: PermissionError"
        for hour, (name, is_in_trial, row) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                if is_in_trial:
                    self._open_trial()
                with mock.patch.object(dc.os, "unlink", _refuse_canary):
                    self._ingest_trial_rows(row)

                named = [line for line in self.stderr.splitlines() if fault in line]
                self.assertEqual(
                    [f"WARN: manifest binding — {fault}" in line for line in named], [True], name
                )
                self.assertIn(_ROSTER[0], self._get_canaries(), name)

    def test_each_no_trial_delivery_writes_one_ledger_row_keyed_by_its_spool_line(self) -> None:
        self._append(self.live_log, _get_delivery_line(_ROSTER[0], salt="3"))
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        racing = _get_delivery_line(_ROSTER[1], salt="none", text_sha256=_PLAIN_SHA256)
        self._append(spool, racing)
        self._ingest(_CYCLE_2)  # the final re-read: line 0 again, line 1 new

        self.assertEqual(
            self.ledger.rows,
            [
                (
                    _UNBOUND,
                    {
                        "agent": agent,
                        "spool": spool.name,
                        "line_offset": offset,
                        "salt_id": salt_id,
                        "delivered_hash": text_sha256,
                    },
                    f"{_UNBOUND}:{spool.name}:{offset}",
                )
                for offset, (agent, salt_id, text_sha256) in enumerate(
                    ((_ROSTER[0], 3, _AA.SHA256), (_ROSTER[1], None, _PLAIN_SHA256))
                )
            ],
        )

    def test_an_unbound_delivery_row_the_ledger_does_not_take_never_fails_the_ingest(
        self,
    ) -> None:
        # name, the ledger write's outcome, whether the daemon names the row not written
        rows = (
            ("ledger absent or key taken", 0, False),  # the writer WARNs the absent table
            ("ledger write fault", ConnectionError("server closed the connection"), True),
        )
        for hour, (name, outcome, is_named) in enumerate(rows):
            with self.subTest(name):
                self.ledger.write_outcome = outcome
                self._put_canaries()
                self._append(self.live_log, _get_delivery_line(_ROSTER[0], salt="3"))
                ingest = self._ingest(_CYCLE_1 + timedelta(hours=hour))

                self.assertEqual(ingest.status, "ok", name)
                self.assertEqual(self._get_no_trial_agents(), [_ROSTER[0]], name)
                self.assertEqual(self._get_canaries(), sorted(_ROSTER[1:]), name)
                named = re.search(rf"WARN: A/A harness — {_UNBOUND}:\S+:0 not written", self.stderr)
                self.assertEqual(named is not None, is_named, f"{name}: {self.stderr}")

    def test_an_unreadable_ledger_binds_no_row_and_warns_by_name(self) -> None:
        # name, faulting read, fault, whether the row is a foreign-hash row of an open trial
        rows = (
            (
                "open-state read fault",
                "read",
                ConnectionError("server closed the connection"),
                False,
            ),
            (
                "ledger-absent schema",
                "read",
                RuntimeError('relation "core.autoagent_trial_ledger" does not exist'),
                False,
            ),
            (
                "salt-row read fault",
                "salt",
                ConnectionError("server closed the connection"),
                False,
            ),
            (
                "salt-row read fault on a foreign-hash trial row",
                "salt",
                ConnectionError("server closed the connection"),
                True,
            ),
            (
                "open trial state read fault",
                "trials",
                ConnectionError("server closed the socket"),
                False,
            ),
        )
        self._open_aa()
        for hour, (name, seam, fault, is_trial_row) in enumerate(rows):
            with self.subTest(name):
                self.ledger.fault.update(read=None, salt=None, trials=None)
                self.ledger.fault[seam] = fault
                self.ledger.rows.clear()
                self.ledger.trials.clear()
                if is_trial_row:
                    self._open_trial()
                self._put_canaries()
                self._append(
                    self.live_log,
                    _get_delivery_line(
                        _ROSTER[0],
                        salt=_TRIAL.SALT if is_trial_row else _AA.SALT,
                        text_sha256=_PLAIN_SHA256,
                        ts=_AA.IN_WINDOW if is_trial_row else _AA.BEFORE_WINDOW,
                    ),
                )
                ingest = self._ingest(_CYCLE_1 + timedelta(hours=hour))

                self.assertEqual(ingest.status, "ok", name)
                self.assertIn(str(fault)[:40], self.stderr, name)
                self.assertIn("1 delivered row(s)", self.stderr, name)
                self.assertIn("left unbound", self.stderr, name)
                self.assertEqual((self.ledger.rows, self._get_canaries()), ([], sorted(_ROSTER)))


class TestStoredRowsJudgment(_DeliveryCase):
    """Each trial stage judges every open trial's stored rows by the ingest's own rule, ahead of
    its voids and canary writes (plan → The stored-rows judgment)."""

    def setUp(self) -> None:
        super().setUp()
        # the stage's instant: a day after the trials' commit, inside every stated horizon
        self.now = _CYCLE_2
        clock = mock.patch.object(dc.clock, "_get_utc_now", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)

    def _store(self, *lines: str) -> str:
        """Delivery lines stored and never bound (a kill after the store's commit) → the spool."""
        spool = f"{dc.MANIFEST.LOG_NAME}.{len(self.table.rows)}.spool"
        rows, _ = dc._get_manifest_rows("".join(lines).encode("utf-8"), is_final=True)
        self.table.write(spool, rows)
        return spool

    def _get_foreign_line(self, agent: str = _ROSTER[0], text_sha256: str = _PLAIN_SHA256) -> str:
        """A delivery of another text to agent after its trial's commit, its salt naming no row."""
        return _get_delivery_line(agent, salt="3", text_sha256=text_sha256)

    def _get_canary_files(self) -> dict[str, bytes]:
        return {path.stem: path.read_bytes() for path in self.canary_dir.glob("*.json")}

    def _get_lease_end(self, agent: str) -> int:
        return json.loads(self._get_canary_files()[agent])["expires_at"]

    def _get_decided_keys(self) -> list[str]:
        return [key for *_, key in self.ledger.rows]

    def test_a_foreign_row_its_ingest_left_unjudged_is_voided_by_that_cycle_s_stage(self) -> None:
        fault = ConnectionError("server closed the connection")
        # name, the ledger read faulted at the ingest (None = the row stored and never bound)
        rows = (
            ("a salt-read fault at the ingest", "salt"),
            ("the open trial state unreadable at the ingest", "trials"),
            ("the open A/A state unreadable at the ingest", "read"),
            ("a row stored and never bound", None),
        )
        for hour, (name, faulted) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.table.rows.clear()
                self._open_trial()
                self._put_canaries()
                if faulted is None:
                    spool = self._store(self._get_foreign_line())
                else:
                    self.ledger.fault[faulted] = fault
                    spool = self._ingest_trial_rows({"salt": "3", "text_sha256": _PLAIN_SHA256})
                    self.ledger.fault[faulted] = None
                left_by_the_ingest = self._get_decided_keys()

                stderr = self._run_trial_stage()

                decision = f"{_TRIAL.KEY}:decision"
                self.assertEqual((left_by_the_ingest, self._get_decided_keys()), ([], [decision]))
                self.assertEqual(
                    _TRIAL_VOIDED_RE.findall(stderr),
                    [(_TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256, spool, "0", decision)],
                    name,
                )
                warns = [line for line in stderr.splitlines() if "WARN:" in line]
                self.assertEqual(
                    [line for line in warns if "WARN: trial stage — " not in line], [], name
                )
                self.assertEqual(sorted(self._get_canary_files()), sorted(_ROSTER[1:]), name)

    def test_a_void_the_ledger_refuses_is_not_held_and_lands_at_the_stage_that_records_it(
        self,
    ) -> None:
        decision = f"{_TRIAL.KEY}:decision"
        # name, ingest void refused first (False: stored, never bound), stages refused before one takes it
        rows = (
            ("refused at the ingest, taken by the next stage", True, 0),
            ("refused at the ingest and by the next stage", True, 1),
            ("stored and never bound, refused by its first stage", False, 1),
        )
        for hour, (name, is_ingest_void, refused_stages) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.table.rows.clear()
                self._open_trial()
                self.ledger.write_outcome = ConnectionError("server closed the connection")
                if is_ingest_void:
                    spool = self._ingest_trial_rows({"salt": "3", "text_sha256": _PLAIN_SHA256})
                    refused = [("manifest binding", self.stderr)]
                else:
                    self._put_canaries()
                    spool = self._store(self._get_foreign_line())
                    refused = []
                refused += [("trial stage", self._run_trial_stage()) for _ in range(refused_stages)]
                while_refused = (
                    self._get_decided_keys(),
                    sorted(self._get_canary_files()),
                    self._get_report_entries(),
                )
                self.ledger.write_outcome = 1
                landing_stage = self._run_trial_stage()
                self._run_trial_stage()  # the trial decided → no second void

                self.assertEqual(while_refused, ([], sorted(_ROSTER[1:]), []), name)
                self.assertEqual(
                    [_TRIAL_VOID_REFUSED_RE.findall(stderr) for _, stderr in refused],
                    [[(area, _TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256)] for area, _ in refused],
                    name,
                )
                self.assertEqual(self._get_decided_keys(), [decision], name)
                self.assertEqual(
                    _TRIAL_VOIDED_RE.findall(landing_stage),
                    [(_TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256, spool, "0", decision)],
                    name,
                )
                self.assertEqual(self._get_report_entries(), [], name)
                self.assertNotIn(_ROSTER[0], self._get_canary_files(), name)

    def test_a_void_refused_at_the_ingest_outlasts_a_faulted_stage_and_lands_at_the_next_that_reads(
        self,
    ) -> None:
        decision = f"{_TRIAL.KEY}:decision"
        closed = ConnectionError("server closed the connection")

        def _set_store_fault(value: Exception | None) -> None:
            self.table.other_hash_read_fault = value

        def _set_salt_fault(value: Exception | None) -> None:
            self.ledger.fault["salt"] = value

        # name, the switch of the read that cycle's stage faults on, its fault
        rows = (
            ("the stored-rows read faults", _set_store_fault, closed),
            (
                "the store has no exposure columns",
                _set_store_fault,
                _UndefinedColumn("column m.delivered does not exist"),
            ),
            ("the salt read faults on the trial's other-hash row", _set_salt_fault, closed),
        )
        for hour, (name, set_fault, fault) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.table.rows.clear()
                self._open_trial()
                self.ledger.write_outcome = closed
                spool = self._ingest_trial_rows({"salt": "3", "text_sha256": _PLAIN_SHA256})
                self.ledger.write_outcome = 1  # the ledger takes a void: the read alone holds it
                left_by_the_ingest = self._get_canary_files()
                set_fault(fault)
                faulted_stage = self._run_trial_stage()
                set_fault(None)
                after_the_fault = (
                    self._get_decided_keys(),
                    self._get_canary_files(),
                    self._get_report_entries(),
                )
                reading_stage = self._run_trial_stage()
                self._run_trial_stage()  # the trial decided → no second void

                self.assertNotIn(_ROSTER[0], left_by_the_ingest, name)
                self.assertEqual(after_the_fault, ([], left_by_the_ingest, []), name)
                self.assertEqual(_TRIAL_VOIDED_RE.findall(faulted_stage), [], name)
                self.assertEqual(
                    _TRIAL_VOIDED_RE.findall(reading_stage),
                    [(_TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256, spool, "0", decision)],
                    name,
                )
                self.assertEqual(self._get_decided_keys(), [decision], name)

    def test_repeated_stages_over_own_hash_rows_decide_nothing_and_renew_the_canary(self) -> None:
        self._open_trial()
        self._ingest_trial_rows({}, {"ts": _TRIAL.START_SECOND})
        instants = [_CYCLE_2, _CYCLE_3]
        lease_ends = []
        for instant in instants:
            self.now = instant
            self._run_trial_stage()
            lease_ends.append(self._get_lease_end(_ROSTER[0]))

        self.assertEqual(self._get_decided_keys(), [])
        self.assertEqual(
            lease_ends, [int((instant + dc.CANARY.LEASE).timestamp()) for instant in instants]
        )

    def test_two_foreign_rows_of_one_trial_void_it_once_naming_the_first_stored(self) -> None:
        self._open_trial()
        later = self._get_foreign_line(text_sha256=_AA.SHA256)
        spool = self._store(self._get_foreign_line(), later)

        stderr = self._run_trial_stage()

        decision = f"{_TRIAL.KEY}:decision"
        self.assertEqual(self._get_decided_keys(), [decision])
        self.assertEqual(
            _TRIAL_VOIDED_RE.findall(stderr),
            [(_TRIAL.KEY, _ROSTER[0], _PLAIN_SHA256, spool, "0", decision)],
        )

    def test_the_stage_s_own_read_fault_voids_nothing_and_leaves_each_unjudged_canary_as_it_is(
        self,
    ) -> None:
        fault = ConnectionError("server closed the connection")
        started, unstarted = _ROSTER[:2]
        keys = f"{_TRIAL.KEY}, live-trial-9002"
        # name, the faulted read's switch, the WARN's cause, the trials it names unjudged
        rows = (
            (
                "the stored-rows read",
                lambda value: setattr(self.table, "other_hash_read_fault", value),
                "stored manifest rows unreadable: ",
                "; no open trial judged this cycle",
            ),
            (
                "the salt read",
                lambda value: self.ledger.fault.update(salt=value),
                "salt rows unreadable: ",
                f"; trial(s) {keys} not judged this cycle",
            ),
        )
        for hour, (name, set_fault, cause, unjudged) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.table.rows.clear()
                for earlier in self.canary_dir.glob("*.json"):
                    earlier.unlink()
                self._open_trial(started)
                self._open_trial(unstarted, salt="9002", started_at=None)
                self._put_canaries((started,))
                self._store(self._get_foreign_line(started), self._get_foreign_line(unstarted))
                set_fault(fault)

                stderr = self._run_trial_stage()
                set_fault(None)

                # no void, no start row · one file not renewed, the other not written
                self.assertEqual(self.ledger.rows, [], name)
                self.assertEqual(self._get_canary_files(), {started: b"{}"}, name)
                (warn,) = [line for line in stderr.splitlines() if "unreadable" in line]
                self.assertIn(f"WARN: trial stage — {cause}ConnectionError", warn, name)
                self.assertIn(unjudged, warn, name)

    def test_a_read_fault_still_voids_a_trial_unstarted_at_its_horizon_and_removes_its_file(
        self,
    ) -> None:
        fault = ConnectionError("server closed the connection")
        # name, the faulted read's switch
        rows = (
            (
                "the stored-rows read",
                lambda value: setattr(self.table, "other_hash_read_fault", value),
            ),
            ("the salt read", lambda value: self.ledger.fault.update(salt=value)),
        )
        self.now = _TRIAL.COMMIT + timedelta(days=84)  # the horizon its pre-registration states
        for hour, (name, set_fault) in enumerate(rows):
            with self.subTest(name):
                self._use_log_dir(hour)
                self.table.rows.clear()
                self._open_trial(started_at=None)
                self._put_canaries((_ROSTER[0],))  # a kill between the write and its start row
                self._store(self._get_foreign_line())
                set_fault(fault)

                stderr = self._run_trial_stage()
                set_fault(None)

                void = {"void": {"reason": "unstarted", "agent": _ROSTER[0]}}
                self.assertEqual(
                    [(payload, key) for _, payload, key in self.ledger.rows],
                    [(void, f"{_TRIAL.KEY}:decision")],
                    name,
                )
                self.assertEqual(self._get_canary_files(), {}, name)
                (warn,) = [line for line in stderr.splitlines() if "unreadable" in line]
                self.assertIn("left to its lease unless its unstarted void removes it", warn, name)

    def test_a_salt_read_fault_leaves_unjudged_only_a_trial_holding_an_other_hash_row(self) -> None:
        holding, clean = _ROSTER[:2]
        self._open_trial(holding)
        self._open_trial(clean, salt="9002")
        self._put_canaries((holding, clean))
        self._store(self._get_foreign_line(holding))
        self.ledger.fault["salt"] = ConnectionError("server closed the connection")

        stderr = self._run_trial_stage()

        self.assertEqual(self.ledger.rows, [])
        self.assertEqual(self._get_canary_files()[holding], b"{}")
        self.assertEqual(
            self._get_lease_end(clean), int((self.now + dc.CANARY.LEASE).timestamp())
        )
        (warn,) = [line for line in stderr.splitlines() if "unreadable" in line]
        self.assertIn(f"; trial(s) {_TRIAL.KEY} not judged this cycle", warn)

    def test_two_open_trials_on_one_agent_judge_its_stored_rows_against_the_newer_alone(
        self,
    ) -> None:
        agent = _ROSTER[0]
        older_sha256 = self._open_trial(agent)
        newer_sha256 = self._open_trial(agent, salt="9002", text="the newer trial's text")
        self.ledger.trials[-1]["recorded_at"] = _TRIAL.COMMIT + timedelta(hours=1)
        spool = self._store(
            # after the older's commit, before the newer's: no trial's row at the stage
            _get_delivery_line(
                agent, salt="3", text_sha256=_PLAIN_SHA256, ts="2026-10-05T10:30:00Z"
            ),
            self._get_foreign_line(agent, newer_sha256),  # the newer's own text
            self._get_foreign_line(agent, older_sha256),  # the older's text under the newer
        )

        stderr = self._run_trial_stage()

        decision = "live-trial-9002:decision"
        self.assertEqual(self._get_decided_keys(), [decision])
        self.assertEqual(
            _TRIAL_VOIDED_RE.findall(stderr),
            [("live-trial-9002", agent, older_sha256, spool, "2", decision)],
        )

    def test_a_schema_without_the_exposure_columns_stops_every_canary_write_and_names_its_migration(
        self,
    ) -> None:
        started, unstarted, past_bound = _ROSTER
        self._open_trial(started)
        self._open_trial(unstarted, salt="9002", started_at=None)
        self._open_trial(past_bound, salt="9003", started_at=None)
        self.ledger.trials[-1]["recorded_at"] = _TRIAL.COMMIT - timedelta(days=84)
        self._put_canaries((started,))
        self._store(self._get_foreign_line(started))
        self.table.other_hash_read_fault = _UndefinedColumn("column m.delivered does not exist")

        stderr = self._run_trial_stage()

        # the unstarted void alone: no foreign-hash void from the store, no start row
        unstarted_void = {"void": {"reason": dc.LIVE_TRIAL.UNSTARTED_REASON, "agent": past_bound}}
        self.assertEqual(
            self.ledger.rows,
            [(dc.pg_access.TRIAL_LEDGER.EVENT.LIVE_DECISION, unstarted_void, "live-trial-9003:decision")],
        )
        # one file not renewed, the other not written
        self.assertEqual(self._get_canary_files(), {started: b"{}"})
        warns = [line for line in stderr.splitlines() if "WARN:" in line]
        (named,) = [line for line in warns if _EXPOSURE_MIGRATION in line]
        self.assertIn(
            "WARN: trial stage — core.spawn_manifest has no exposure columns "
            f"(apply migration {_EXPOSURE_MIGRATION}); no open trial judged until",
            named,
        )
        (voided,) = [line for line in warns if line != named]
        self.assertIn("trial live-trial-9003 voided: ", voided)

    def _get_verdict(
        self, hour: int, line: str, open_trials: Callable[[], None], *, is_stage: bool
    ) -> tuple[list[str], bool]:
        """One delivery line in a fresh log root — judged by a fault-free ingest, or stored unbound
        and judged by the stage → (the ledger keys written, whether _ROSTER[0]'s file stands)."""
        self._use_log_dir(hour)
        self.table.rows.clear()
        open_trials()
        self._put_canaries()
        if is_stage:
            self._store(line)
            self._run_trial_stage()
        else:
            self._append(self.live_log, line)
            self._ingest(self.cycle)
        return self._get_decided_keys(), _ROSTER[0] in self._get_canary_files()

    def test_the_stage_s_verdict_on_a_stored_row_equals_a_fault_free_ingest_s_on_the_same_line(
        self,
    ) -> None:
        own_text, other_text = "an earlier trial of the agent", "a trial of another agent"
        self.ledger.event_by_id = {int(_AA.SALT): dc.pg_access.TRIAL_LEDGER.EVENT.AA_START}

        def open_trials() -> None:
            self._open_trial()
            self._open_trial(salt="8800", text=own_text, is_decided=True)
            self._open_trial(_ROSTER[1], salt="8801", text=other_text, is_decided=True)

        void = ([f"{_TRIAL.KEY}:decision"], False)
        no_void: tuple[list[str], bool] = ([], True)
        # name, the row's salt, the text it delivered, both judges' verdict
        rows = (
            ("the A/A text on an aa-start salt", _AA.SALT, "", no_void),
            ("its own decided pre-registration's salt and text", "8800", own_text, no_void),
            ("another agent's decided pre-registration's salt and text", "8801", other_text, void),
        )
        for index, (name, salt, text, verdict) in enumerate(rows):
            with self.subTest(name):
                text_sha256 = hashlib.sha256(text.encode("utf-8")).hexdigest()
                line = _get_delivery_line(_ROSTER[0], salt=salt, text_sha256=text_sha256)

                at_ingest = self._get_verdict(2 * index, line, open_trials, is_stage=False)
                at_stage = self._get_verdict(2 * index + 1, line, open_trials, is_stage=True)

                self.assertEqual((at_ingest, at_stage), (verdict, verdict), name)

    def test_a_foreign_row_voids_its_own_trial_alone_and_the_other_trial_s_canary_is_renewed(
        self,
    ) -> None:
        voided, kept = _ROSTER[:2]
        self._open_trial(voided)
        self._open_trial(kept, salt="9002")
        self._put_canaries((voided, kept))
        self._store(self._get_foreign_line(voided))

        self._run_trial_stage()

        self.assertEqual(self._get_decided_keys(), [f"{_TRIAL.KEY}:decision"])
        self.assertEqual(sorted(self._get_canary_files()), [kept])
        self.assertEqual(self._get_lease_end(kept), int((self.now + dc.CANARY.LEASE).timestamp()))

    def test_a_row_foreign_at_its_ingest_reads_racing_at_a_stage_after_its_other_trial_is_decided(
        self,
    ) -> None:
        agent, other_text = _ROSTER[0], "the agent's other trial"
        other_sha256 = hashlib.sha256(other_text.encode("utf-8")).hexdigest()
        line = _get_delivery_line(agent, salt="8800", text_sha256=other_sha256)

        def open_trials(*, is_other_decided: bool) -> None:
            self._open_trial(agent, salt="8800", text=other_text, is_decided=is_other_decided)
            self._open_trial(agent)

        at_ingest = self._get_verdict(
            0, line, lambda: open_trials(is_other_decided=False), is_stage=False
        )
        at_a_later_stage = self._get_verdict(
            1, line, lambda: open_trials(is_other_decided=True), is_stage=True
        )

        self.assertEqual(at_ingest, ([f"{_TRIAL.KEY}:decision"], False))
        self.assertEqual(at_a_later_stage, ([], True))

    def test_a_stored_row_started_before_the_commit_s_second_voids_nothing(self) -> None:
        self._open_trial()
        self._put_canaries()
        self._store(
            _get_delivery_line(
                _ROSTER[0], salt="3", text_sha256=_PLAIN_SHA256, ts=_TRIAL.BEFORE_COMMIT
            )
        )

        self._run_trial_stage()

        self.assertEqual(self.ledger.rows, [])
        self.assertEqual(
            self._get_lease_end(_ROSTER[0]), int((self.now + dc.CANARY.LEASE).timestamp())
        )


class TestStoredOtherHashRows(_IngestCase):
    """The stage's read of the open trials' stored delivered rows of another canary text."""

    _SPOOL = "inject-scope-rules.manifest.log.20261005T030000Z.4242.spool"

    def test_each_mapped_trial_s_delivered_other_hash_rows_from_its_commit_second_are_returned(
        self,
    ) -> None:
        case = _get_other_hash_case()
        rows, _ = dc._get_manifest_rows(case.text.encode("utf-8"), is_final=True)
        self.table.write(self._SPOOL, rows)

        stored = dc._read_other_hash_rows(case.trials)

        self.assertEqual([case.names[item.row.line_offset] for item in stored], case.returned)
        self.assertEqual(
            stored,
            [dc.StoredManifestRow(self._SPOOL, rows[item.row.line_offset]) for item in stored],
        )
        self.assertEqual(self.database.refused, [])

    def test_a_read_fault_is_raised_and_absent_exposure_columns_name_their_migration(self) -> None:
        dropped = ConnectionError("server closed the connection unexpectedly")
        absent = _UndefinedColumn("column m.delivered does not exist")
        faults = (
            ("a store fault", dropped, ConnectionError, str(dropped)),
            (
                "the exposure columns absent",
                absent,
                dc.ManifestExposureAbsent,
                f"apply migration {_EXPOSURE_MIGRATION}",
            ),
        )
        for name, fault, raised_type, text in faults:
            with self.subTest(name):
                self.table.other_hash_read_fault = fault

                with self.assertRaises(Exception) as raised:
                    dc._read_other_hash_rows(_get_other_hash_case().trials)

                self.assertIs(type(raised.exception), raised_type)
                self.assertIn(text, str(raised.exception))


class TestManifestCloseRecord(_IngestCase):
    def _set_real_event_writer(self, db_path: Path) -> None:
        """The shipped close-row writer over a stand-in store, which has no table until created."""
        writer = self.enterContext(stub.load_helper(db_path))
        self.enterContext(
            mock.patch.object(
                dc.pg_access, "_pg_write_loop_event", writer.write_autoagent_loop_event
            )
        )

    def test_a_closed_spool_records_lines_read_and_lines_without_a_row_and_no_rule_line_change(
        self,
    ) -> None:
        self._append(self.live_log, _get_line() + "not a manifest line\n" + _get_line("b77"))
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()

        ingest = self._ingest(_CYCLE_2)

        (close,) = ingest.closed
        self.assertEqual((close.spool, close.lines_read, close.rows_present), (spool.name, 3, 2))
        (event,) = self.events
        self.assertEqual(
            (
                event["eval_result"],
                event["subject"],
                event["changes_added"],
                event["changes_removed"],
                event["lines_read"],
                event["lines_without_row"],
            ),
            ("manifest-spool-closed", spool.name, 0, 0, 3, 1),
        )
        self.assertIn("1 line(s) without a row", self.stderr)

    def test_a_spool_whose_close_row_is_not_stored_stays_and_is_not_reported_closed(self) -> None:
        self._append(self.live_log, _get_line() * 2)
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        self._append(self.live_log, _get_line("next-cycle"))
        self._set_real_event_writer(self.base_root / "loop-events.sqlite")

        ingest = self._ingest(_CYCLE_2)

        self.assertEqual(self._get_spools(), [spool], "a spool was unlinked without its close row")
        self.assertTrue(self.live_log.exists(), "the live log was renamed past a pending spool")
        self.assertEqual(ingest.closed, [])
        self.assertTrue(ingest.status.startswith("skipped:"), ingest.status)
        self.assertRegex(
            self.stderr,
            rf"spool {re.escape(spool.name)} kept, .* — OperationalError: .*autoagent_loop_events",
        )

    def test_the_cycle_after_an_unstored_close_row_stores_it_once_and_removes_the_spool(
        self,
    ) -> None:
        self._append(self.live_log, _get_line() * 2)
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()
        store = self.base_root / "loop-events.sqlite"
        self._set_real_event_writer(store)
        self._ingest(_CYCLE_2)
        stub.create_loop_events_table(store)

        self._ingest(_CYCLE_3)

        self.assertFalse(spool.exists(), "the kept spool was not closed")
        columns = ("subject", "lines_read", "lines_without_row")
        self.assertEqual(
            stub.read_loop_events(store, columns),
            [dict(zip(columns, (spool.name, "2", "0"), strict=True))],
        )
        self.assertEqual(self.table.count(spool.name), 2)

    def test_a_nul_bearing_line_is_read_without_a_row_and_its_spool_still_closes(
        self,
    ) -> None:
        zero_filled = _get_line("c03").replace("budget-dev", "budget-dev\x00\x00\x00")
        self._append(self.live_log, _get_line() + zero_filled)
        self._ingest(_CYCLE_1)
        (spool,) = self._get_spools()

        ingest = self._ingest(_CYCLE_2)

        self.assertFalse(spool.exists(), "a NUL-bearing line kept its spool open")
        (close,) = ingest.closed
        self.assertEqual(
            (close.spool, close.lines_read, close.rows_present), (spool.name, 2, 1)
        )


class TestManifestCoverageAfterRotation(_IngestCase):
    def test_manifest_coverage_counts_the_rotated_lines(self) -> None:
        self._append(self.live_log, _get_line() * 3)
        self._ingest(_CYCLE_1)
        self.assertFalse(self.live_log.exists())
        home = self.base_root / "home"
        home.mkdir()

        result = subprocess.run(
            ["bash", str(_HOOK_SH), "--manifest-coverage"],
            env={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(home),
                "GA_DATA_ROOT": str(self.base_root),
            },
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("records=3 agents=1", result.stdout)


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class TestManifestLineParse(unittest.TestCase):
    """A MANIFEST line's canary exposure fields → the row's arm, salt id, delivered and hash."""

    def test_exposure_fields_parse_to_their_column_values(self) -> None:
        rows = (
            ("line predating the fields", "", _PRE_FIELD),
            ("treatment, delivered", _TREATED.EXPOSURE, _TREATED.FIELDS),
            ("control, salt read", _CONTROL.EXPOSURE, _CONTROL.FIELDS),
            (
                "no salt read",
                " arm=none salt_id=none delivered=0 delivered_hash=none",
                (None, None, False, None),
            ),
            (
                "salt at the BIGINT maximum",
                f" arm=1 salt_id={2**63 - 1} delivered=0 delivered_hash=none",
                (1, 2**63 - 1, False, None),
            ),
        )
        for name, exposure, fields in rows:
            with self.subTest(name):
                row = dc._get_manifest_row(0, _get_line(exposure=exposure).rstrip("\n"))
                self.assertIsNotNone(row)
                self.assertEqual(row[7:], fields)
                self.assertEqual(row[6], "emit,meter,budget-dev")

    def test_exposure_fields_no_column_can_hold_give_no_row(self) -> None:
        # An uninsertable value would fail the spool's insert on every cycle.
        rows = (
            ("salt past BIGINT", f" arm=1 salt_id={2**63} delivered=0 delivered_hash=none"),
            (
                "salt past the digits int() converts",
                f" arm=1 salt_id=1{'0' * 5000} delivered=0 delivered_hash=none",
            ),
            ("arm outside 0 and 1", " arm=2 salt_id=3 delivered=0 delivered_hash=none"),
            ("delivered not a flag", " arm=1 salt_id=3 delivered=yes delivered_hash=none"),
            (
                "hash past 64 characters",
                f" arm=1 salt_id=3 delivered=1 delivered_hash={_PLAIN_SHA256}0",
            ),
        )
        for name, exposure in rows:
            with self.subTest(name):
                line = _get_line(exposure=exposure).rstrip("\n")
                self.assertIsNone(dc._get_manifest_row(0, line))

    def test_a_ctx_bytes_no_column_can_hold_gives_no_row(self) -> None:
        rows = (
            ("ctx_bytes past INTEGER", str(2**31)),
            ("ctx_bytes past the digits int() converts", f"1{'0' * 5000}"),
        )
        for name, ctx_bytes in rows:
            with self.subTest(name):
                line = (
                    _get_line()
                    .rstrip("\n")
                    .replace("ctx_bytes=1166", f"ctx_bytes={ctx_bytes}")
                )
                self.assertIsNone(dc._get_manifest_row(0, line))


_FIELD_RE = re.compile(r" (\w+)=(\S*)")


def _seal_canary_body(data_root: Path, agent: str, body: dict) -> str:
    """The mac the daemon seals a canary body with, under the key in `data_root`/secrets (created)."""
    lib = str(_AUTOAGENT_DIR / "lib")
    if lib not in sys.path:
        sys.path.insert(0, lib)
    import daemon_signing  # noqa: PLC0415 — stdlib-only module beside the daemon

    with mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(data_root)}):
        key = daemon_signing.get_key(should_create=True)
    return daemon_signing.sign(
        daemon_signing.PURPOSE.CANARY_FILE, daemon_signing.get_canary_fields(agent, body), key=key
    )


def _get_arm(salt_id: str, agent_id: str) -> str:
    """The daemon's recomputation: sha256 of the decimal salt then the MANIFEST agent_id, mod 2."""
    return str(int(hashlib.sha256(f"{salt_id}{agent_id}".encode()).hexdigest(), 16) % 2)


@unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "jq or bash not on PATH")
class TestManifestArmParity(unittest.TestCase):
    """The hook's MANIFEST arm and delivered hash equal Python hashlib over the line's values."""

    _AGENT = "glass-atrium-dev-python"

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.canary = self.root / "data" / "learning" / "canary" / f"{self._AGENT}.json"
        self.canary.parent.mkdir(parents=True)

    def _spawn(self, salt: int, raw_agent_id: str, text: str) -> dict[str, str]:
        line = self._spawn_line(salt, raw_agent_id, text)
        return dict(_FIELD_RE.findall(line.split(" blocks=", 1)[0]))

    def _spawn_line(self, salt: int, raw_agent_id: str, text: str) -> str:
        body = {
            "salt": salt,
            "text_sha256": hashlib.sha256(text.encode()).hexdigest(),
            "expires_at": int(datetime.now(UTC).timestamp()) + 3600,
            "text": text,
        }
        # sealed as the daemon seals it — the hook delivers no file without the daemon key's mac
        body["mac"] = _seal_canary_body(self.root, self._AGENT, body)
        self.canary.write_text(json.dumps(body), encoding="utf-8")
        log = self.root / "manifest.log"
        log.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", str(_HOOK_SH)],
            input=json.dumps({"agent_type": self._AGENT, "agent_id": raw_agent_id}),
            env={
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(self.root / "home"),
                "GA_DATA_ROOT": str(self.root),
                "INJECT_SCOPE_RULES_MANIFEST_LOG": str(log),
                "INJECT_SCOPE_RULES_DROP_LOG": str(self.root / "drop.log"),
                "INJECT_SCOPE_RULES_SPAWN_COUNTER": str(self.root / "spawns.count"),
                "INJECT_SCOPE_RULES_AGENTS_DIR": "/nonexistent",
                "INJECT_SCOPE_RULES_BUDGET_SRC": "/nonexistent",
                "INJECT_SCOPE_RULES_WIKI_UNTRUSTED_SRC": "/nonexistent",
                "SUBAGENT_BUDGET_METER_OFF": "1",
            },
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return log.read_text(encoding="utf-8")

    def test_the_arm_and_delivered_hash_equal_hashlib_over_the_recorded_values(self) -> None:
        # name, salt, raw envelope agent_id, canary text, the agent_id the MANIFEST records
        rows = (
            ("text ending in a newline", 7, "a1", "line one\nline two\n", "a1"),
            ("empty text, id ending in a newline", 12, "a1\n", "", "a1"),
            (
                "multibyte text and id",
                45,
                "id-\ud55c\uae00-7",
                "\ud55c\uae00 \u00b7 \u2192 \U0001f680",
                "id--7",
            ),
            ("control arm", 3, "a1", "plain", "a1"),
            ("salt past 32 bits", 2**40 + 3, "7c1b5a9e-3d42", "plain", "7c1b5a9e-3d42"),
        )
        delivered_texts = set()
        arms = set()
        for name, salt, raw_id, text, recorded_id in rows:
            with self.subTest(name):
                fields = self._spawn(salt, raw_id, text)
                self.assertEqual((fields["agent_id"], fields["salt_id"]), (recorded_id, str(salt)))
                self.assertEqual(fields["arm"], _get_arm(fields["salt_id"], fields["agent_id"]))
                want_hash = hashlib.sha256(text.encode()).hexdigest()
                treated = fields["arm"] == "1"
                self.assertEqual(
                    (fields["delivered"], fields["delivered_hash"]),
                    ("1", want_hash) if treated else ("0", "none"),
                )
                arms.add(fields["arm"])
                if treated:
                    delivered_texts.add(name)
        # The table must exercise both arms and deliver each text shape, or a row proves nothing.
        self.assertEqual(arms, {"0", "1"})
        self.assertEqual(len(delivered_texts), 3, delivered_texts)
        # The reduction row's raw and recorded ids split the arms, or a raw-id hash goes unseen.
        raw_id_splits = {
            name
            for name, salt, raw_id, _, recorded_id in rows
            if _get_arm(str(salt), raw_id) != _get_arm(str(salt), recorded_id)
        }
        self.assertIn("multibyte text and id", raw_id_splits)

    @unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
    def test_a_hook_line_round_trips_through_the_parser_with_every_exposure_field(self) -> None:
        rows = (
            ("treatment, delivered", 7, "a1", "line one\nline two\n"),
            ("control", 3, "a1", "plain"),
            ("unknown agent_id, no arm", 5, "", "plain"),
        )
        arms = set()
        for name, salt, raw_id, text in rows:
            with self.subTest(name):
                line = self._spawn_line(salt, raw_id, text)
                fields = dict(_FIELD_RE.findall(line.split(" blocks=", 1)[0]))
                row = dc._get_manifest_row(0, line.rstrip("\n"))
                self.assertIsNotNone(row, line)
                self.assertEqual(
                    row[7:],
                    (
                        None if fields["arm"] == "none" else int(fields["arm"]),
                        None if fields["salt_id"] == "none" else int(fields["salt_id"]),
                        fields["delivered"] == "1",
                        None if fields["delivered_hash"] == "none" else fields["delivered_hash"],
                    ),
                )
                arms.add(fields["arm"])
        # Both arms and the no-arm form, or a field form goes unexercised.
        self.assertEqual(arms, {"0", "1", "none"})

    def test_an_empty_agent_id_records_unknown_with_no_arm(self) -> None:
        fields = self._spawn(5, "", "plain")

        self.assertEqual(
            (fields["agent_id"], fields["arm"], fields["delivered"]), ("unknown", "none", "0")
        )


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class TestManifestIngestCycleWiring(unittest.TestCase):
    """run_cycle ingests the install log root first, except in the no-write mode."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.live_log = self.root / "logs" / dc.MANIFEST.LOG_NAME
        self.live_log.parent.mkdir()
        self.live_log.write_text(_get_line(), encoding="utf-8")
        (self.root / "agents").mkdir()
        env = mock.patch.dict(os.environ, {"GA_DATA_ROOT": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.pg_reach = seal_pg_reach(self)
        set_install_tree(self)

    def _run(self, *, skip_loop_emit: bool) -> tuple[object, str]:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            report = dc.run_cycle(
                log_path=self.root / "learning-log.md",
                agents_dir=self.root / "agents",
                skip_haiku=True,
                skip_pre_verify=True,
                skip_loop_emit=skip_loop_emit,
            )
        self.assertEqual(self.pg_reach, [])
        return report, stderr.getvalue()

    def _open_db_boundary(self) -> list[str]:
        """Manifest writes + the pattern read answer, other PG calls refuse; all logged."""
        calls: list[str] = []
        table = _SpawnManifestTable()

        def write(spool: str, rows: list[tuple[object, ...]]) -> int:
            calls.append(f"manifest-write:{spool}")
            return table.write(spool, rows)

        def read_pending_patterns() -> list[dict[str, object]]:
            calls.append("pattern-read")
            return []

        def get_unreachable(name: str) -> Callable[..., None]:
            def refuse(*_args: object, **_kwargs: object) -> None:
                calls.append(name)
                raise ConnectionRefusedError(f"{name}: no database in this test")

            return refuse

        # After the seal: each replaces one seam the seal already covers.
        for name, value in (
            ("HAS_PG_LOOP_WRITE", True),
            ("HAS_PG_PATTERN_READ", True),
            ("_pg_count_spawn_manifest", table.count),
            ("_pg_write_spawn_manifest", write),
            ("_pg_read_pending_patterns", read_pending_patterns),
            ("_pg_connect", get_unreachable("pg-connect")),
            ("_pg_write_corpus_audit", get_unreachable("corpus-audit-write")),
            ("_pg_write_trial_ledger_row", get_unreachable("trial-ledger-write")),
            ("_pg_read_held_trials", get_unreachable("held-trials-read")),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # armed loop flag → TRIAL_LEDGER + status fragment read, both unbound without psycopg
        for name, value in (
            ("TRIAL_LEDGER", stub.get_trial_ledger()),
            ("_PG_PROPOSAL_STATUS_SQL", stub.get_proposal_status_sql()),
        ):
            patcher = mock.patch.object(get_seam_owner(name), name, value, create=not hasattr(get_seam_owner(name), name))
            patcher.start()
            self.addCleanup(patcher.stop)
        return calls

    def test_a_no_write_cycle_neither_renames_nor_ingests(self) -> None:
        report, stderr = self._run(skip_loop_emit=True)

        self.assertEqual(
            sorted(p.name for p in self.live_log.parent.iterdir()), [dc.MANIFEST.LOG_NAME]
        )
        self.assertIsNone(report.manifest_ingest)
        self.assertIn("manifest ingest skipped — no-write mode", stderr)

    def test_a_writing_cycle_ingests_the_install_log_root_before_its_first_metric_read(
        self,
    ) -> None:
        calls = self._open_db_boundary()

        report, _ = self._run(skip_loop_emit=False)

        spool = report.manifest_ingest.rotated_to
        self.assertEqual(report.manifest_ingest.status, "ok")
        self.assertTrue((self.live_log.parent / spool).is_file(), "spool not in the log root")
        self.assertFalse(self.live_log.exists(), "the install live log was not rotated")
        self.assertIn("pattern-read", calls)
        self.assertEqual(calls[: calls.index("pattern-read")], [f"manifest-write:{spool}"])


@unittest.skipIf(dc is None, f"daemon_cycle import failed: {_IMPORT_ERROR}")
class TestSpawnManifestWriterLivePg(unittest.TestCase):
    """The writer's, the spool close's, the binding reads' and the stored-rows read's real SQL on
    the ephemeral cluster; skips anywhere else."""

    _SPOOL = "inject-scope-rules.manifest.log.20261005T030000Z.4242.spool"
    # Built by live-pg-ephemeral.bats up to the migration adding the exposure columns.
    _ABSENT_DB = "spawn_manifest_exposure_absent"
    # Built by live-pg-ephemeral.bats; cloned per test — the ledger is append-only.
    _LEDGER_TEMPLATE = "trial_ledger_tpl"

    def setUp(self) -> None:
        self.conn = get_ephemeral_connection()
        self.addCleanup(self.conn.close)
        import _pg_dual_write_daemon as writer

        self.writer = writer
        self.addCleanup(self._delete_rows, self.conn)

    def _delete_rows(self, conn) -> None:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM core.spawn_manifest WHERE spool = %s", (self._SPOOL,))
        conn.commit()

    def _get_rows(self, data: str, *, is_final: bool) -> list[tuple[object, ...]]:
        rows, _ = dc._get_manifest_rows(data.encode("utf-8"), is_final=is_final)
        return rows

    def _use_ledger(self) -> None:
        """A ledger clone this test owns, the daemon's reads pointed at it."""
        dbname = f"mi_{os.getpid()}_{uuid.uuid4().hex[:8]}"
        self._run_admin(f'CREATE DATABASE "{dbname}" TEMPLATE "{self._LEDGER_TEMPLATE}"')
        self.addCleanup(self._run_admin, f'DROP DATABASE "{dbname}" WITH (FORCE)')
        self.ledger = lambda: get_connection(dbname)
        patcher = mock.patch.object(dc.pg_access, "_pg_connect", self.ledger)
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def _run_admin(statement: str) -> None:
        with get_connection("eph_bootstrap", autocommit=True) as admin:
            admin.execute(statement)

    def _create_ledger_row(
        self,
        event: str,
        payload: dict[str, object],
        dedupe_key: str,
        trial: SimpleNamespace | None = None,
        recorded_at: datetime | None = None,
    ) -> int:
        """One ledger row → its id; a live trial's row carries its key, agent and pattern id."""
        ledger = stub.get_trial_ledger()
        columns = (trial.key, trial.agent, trial.pattern_id) if trial else (None, None, None)
        actor = ledger.ACTOR.LIVE if trial else ledger.ACTOR.AA
        with self.ledger() as conn:
            return conn.execute(
                "INSERT INTO core.autoagent_trial_ledger (recorded_at, trial_key, agent,"
                " learning_pattern_id, event, actor, payload, dedupe_key) VALUES"
                " (COALESCE(%s::timestamptz, CURRENT_TIMESTAMP), %s, %s, %s, %s, %s, %s::jsonb, %s)"
                " RETURNING id",
                (recorded_at, *columns, event, actor, json.dumps(payload), dedupe_key),
            ).fetchone()[0]

    def _create_live_trial(self, agent: str, offset: int) -> SimpleNamespace:
        """A live pre-registration of agent's trial → its row id, key, pattern id, canary hash
        and commit instant."""
        text = f"{_TRIAL_TEXT} ({agent})"
        trial = SimpleNamespace(
            key=f"{7101 + offset:064x}",
            agent=agent,
            pattern_id=51 + offset,
            sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
            committed_at=_TRIAL.COMMIT + timedelta(minutes=offset),
        )
        payload = {
            "proposal_id": 7101 + offset,
            "canary": {"text": text, "text_sha256": trial.sha256},
        }
        event = stub.get_trial_ledger().EVENT.LIVE_PREREGISTRATION
        trial.id = self._create_ledger_row(event, payload, trial.key, trial, trial.committed_at)
        return trial

    def _create_live_trials(self) -> SimpleNamespace:
        """Three live trials: unstarted, started (a :start row) and decided (a :decision row
        only) — with the decision row's id."""
        states = ("unstarted", "started", "decided")
        trials = SimpleNamespace(
            **{
                state: self._create_live_trial(agent, offset)
                for offset, (state, agent) in enumerate(zip(states, _ROSTER, strict=True))
            }
        )
        event = stub.get_trial_ledger().EVENT
        started, decided = trials.started, trials.decided
        start = {"started_at": _TRIAL.START.isoformat(), "text_sha256": started.sha256}
        self._create_ledger_row(event.LIVE_START, start, f"{started.key}:start", started)
        trials.decision_id = self._create_ledger_row(
            event.LIVE_DECISION,
            {"harm": {"reason": "primary", "agent": decided.agent}},
            f"{decided.key}:decision",
            decided,
        )
        return trials

    def test_the_binding_read_keys_each_undecided_live_trial_by_agent_with_its_hash_and_instants(
        self,
    ) -> None:
        self._use_ledger()
        trials = self._create_live_trials()

        bindings = dc._read_trial_bindings()

        self.assertEqual(
            bindings,
            {
                trial.agent: dc.TrialBinding(
                    trial.agent,
                    trial.key,
                    trial.pattern_id,
                    trial.sha256,
                    trial.committed_at,
                    started_at,
                )
                for trial, started_at in ((trials.unstarted, None), (trials.started, _TRIAL.START))
            },
        )

    def test_the_salt_read_names_given_aa_salts_and_decided_pre_registrations_with_agent_and_hash(
        self,
    ) -> None:
        self._use_ledger()
        trials = self._create_live_trials()
        event = stub.get_trial_ledger().EVENT
        aa_start = self._create_ledger_row(event.AA_START, {}, "aa-start:after:0")
        aa_restart = self._create_ledger_row(
            event.AA_RESTART, {}, f"aa-restart:{aa_start}:2026-10-06"
        )
        aa_result = self._create_ledger_row(event.AA_RESULT, {}, f"aa-result:{aa_start}")
        self._create_ledger_row(event.AA_START, {}, f"aa-start:after:{aa_start}")  # not given
        given = {aa_start, aa_restart, aa_result, trials.decision_id}
        given |= {trial.id for trial in (trials.unstarted, trials.started, trials.decided)}

        salts = dc._read_salt_rows(frozenset(given))

        decided = trials.decided
        self.assertEqual(
            salts,
            dc.SaltRows(
                frozenset({aa_start, aa_restart}), {decided.id: (decided.agent, decided.sha256)}
            ),
        )

    def test_a_re_read_adds_only_lines_appended_since_and_counts_every_row(self) -> None:
        first = _get_line() * 2
        self.assertEqual(
            self.writer.write_spawn_manifest_rows(
                self._SPOOL, self._get_rows(first, is_final=False)
            ),
            2,
        )
        reread = self._get_rows(first + _get_line("late-append"), is_final=True)

        self.assertEqual(self.writer.write_spawn_manifest_rows(self._SPOOL, reread), 3)
        self.assertEqual(self.writer.write_spawn_manifest_rows(self._SPOOL, reread), 3)
        self.assertEqual(self.writer.get_spawn_manifest_row_count(self._SPOOL), 3)

    def test_the_ingest_stores_one_close_row_with_the_spool_s_counts_and_removes_the_spool(
        self,
    ) -> None:
        self._use_ledger()
        set_install_tree(self)
        log_root = tempfile.TemporaryDirectory()
        self.addCleanup(log_root.cleanup)
        live_log = Path(log_root.name) / dc.MANIFEST.LOG_NAME
        live_log.write_text(
            _get_line() + "not a manifest line\n" + _get_line("b77"), encoding="utf-8"
        )
        stderr = io.StringIO()

        with (
            mock.patch.object(self.writer, "_connect", self.ledger),
            contextlib.redirect_stderr(stderr),
        ):
            spool = dc.ingest_manifest_log(live_log, now=_CYCLE_1).rotated_to
            dc.ingest_manifest_log(live_log, now=_CYCLE_2)

        with self.ledger() as conn:
            stored = conn.execute(
                "SELECT event_ts, eval_result, subject, lines_read, lines_without_row"
                " FROM core.autoagent_loop_events"
            ).fetchall()
        self.assertEqual(
            stored,
            [(_CYCLE_2, dc.MANIFEST_SPOOL_CLOSED_EVAL_RESULT, spool, 3, 1)],
            stderr.getvalue(),
        )
        self.assertFalse(live_log.with_name(spool).exists(), "the closed spool stayed")

    def test_exposure_fields_are_stored_and_a_pre_field_line_stores_nulls(self) -> None:
        rows = self._get_rows(
            _get_line(exposure=_TREATED.EXPOSURE) + _get_line(exposure=_CONTROL.EXPOSURE)
            + _get_line(),
            is_final=True,
        )
        self.writer.write_spawn_manifest_rows(self._SPOOL, rows)

        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT arm, salt_id, delivered, delivered_hash FROM core.spawn_manifest"
                " WHERE spool = %s ORDER BY line_offset",
                (self._SPOOL,),
            )
            stored = cur.fetchall()
        self.assertEqual(stored, [_TREATED.FIELDS, _CONTROL.FIELDS, _PRE_FIELD])

    def test_a_schema_without_the_exposure_columns_still_writes_the_row(self) -> None:
        absent = get_connection(self._ABSENT_DB)
        self.addCleanup(absent.close)
        with absent.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'core'"
                " AND table_name = 'spawn_manifest' AND column_name = 'delivered'"
            )
            self.assertEqual(cur.fetchone()[0], 0, "the exposure columns are present")
        self.addCleanup(self._delete_rows, absent)
        rows = self._get_rows(_get_line(exposure=_TREATED.EXPOSURE) * 2, is_final=True)
        stderr = io.StringIO()
        with (
            mock.patch.object(
                self.writer, "_connect", lambda: get_connection(self._ABSENT_DB)
            ),
            contextlib.redirect_stderr(stderr),
        ):
            rows_present = self.writer.write_spawn_manifest_rows(self._SPOOL, rows)

        self.assertEqual(rows_present, 2)
        self.assertRegex(
            stderr.getvalue(), r"DEGRADED .*20261009000000_add_spawn_manifest_arm_fields"
        )

    def test_the_stored_rows_read_returns_each_mapped_trial_s_other_hash_rows_in_one_statement(
        self,
    ) -> None:
        case = _get_other_hash_case()
        rows = self._get_rows(case.text, is_final=True)
        self.writer.write_spawn_manifest_rows(self._SPOOL, rows)

        stored = dc._read_other_hash_rows(case.trials)

        self.assertEqual([case.names[item.row.line_offset] for item in stored], case.returned)
        self.assertEqual(
            stored,
            [dc.StoredManifestRow(self._SPOOL, rows[item.row.line_offset]) for item in stored],
        )

    def test_the_stored_rows_read_on_a_schema_without_the_exposure_columns_names_the_migration(
        self,
    ) -> None:
        absent = mock.patch.object(
            dc.pg_access, "_pg_connect", lambda: get_connection(self._ABSENT_DB)
        )
        absent.start()
        self.addCleanup(absent.stop)

        with self.assertRaises(dc.ManifestExposureAbsent) as raised:
            dc._read_other_hash_rows(_get_other_hash_case().trials)

        self.assertIn(f"apply migration {_EXPOSURE_MIGRATION}", str(raised.exception))
        self.assertEqual(raised.exception.__cause__.sqlstate, "42703")

    def test_unknown_id_lines_store_null_ids_on_separate_rows(self) -> None:
        rows = self._get_rows(_get_line("unknown", "unknown") * 2, is_final=True)
        self.writer.write_spawn_manifest_rows(self._SPOOL, rows)

        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT line_offset, agent_id, session_id, agent_type, ctx_bytes, blocks"
                " FROM core.spawn_manifest WHERE spool = %s ORDER BY line_offset",
                (self._SPOOL,),
            )
            stored = cur.fetchall()
        self.assertEqual(
            stored,
            [
                (0, None, None, "glass-atrium-dev-python", 1166, "emit,meter,budget-dev"),
                (1, None, None, "glass-atrium-dev-python", 1166, "emit,meter,budget-dev"),
            ],
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
