"""Live-DB seal for autoagent, hooks and scripts tests: no test reaches an install's live database.

``seal_pg_reach`` serves tests that drive ``daemon_cycle`` without a database;
``get_seam_owner`` names the module a test patches a ``daemon_cycle`` seam on;
``get_ephemeral_connection`` serves classes that need real PostgreSQL, and its bounded-retry
``get_connection`` serves their fixtures' own connects on the same cluster, plus the
``hooks/test/track-outcome-{schema-mode-completion,so-completion-block,transcript-source}.bats``
row reads and writes on each file's own cluster;
``set_install_tree`` gives a test a temp code tree that is its own install;
``create_trial_ledger_table`` / ``create_live_trial`` seed the trial ledger on the
stdlib stand-in (``scripts/test/_pg_stub_backend.py``, anchored by the caller);
``put_install_config`` writes the rendered config that names a tree's install root;
``read_canary`` reads a canary file with its daemon seal checked (the caller anchors
``autoagent/lib``).
Not a test module (no ``test_`` prefix): consumers anchor this directory on
``sys.path``; ``seal_pg_reach`` callers import ``daemon_cycle`` first.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest import mock

if TYPE_CHECKING:
    from types import ModuleType

    import psycopg

# The two live-trial reads, which daemon_cycle.py and its parts read on
# ``daemon_cycle.trial_ledger``, and the latest A/A start, read on ``daemon_cycle.aa_ledger``.
_TRIAL_LEDGER_SEAMS = ("_pg_read_open_trials", "_pg_read_held_trials")
_AA_LEDGER_SEAMS = ("_read_latest_aa_start",)

# Seam names keyed by the ``daemon_cycle.pg_access`` import-exception attribute that binds them
# there; ``None`` = the reads on ``daemon_cycle.trial_ledger``, which exist on every leg.
_SEAMS: dict[str | None, tuple[str, ...]] = {
    "_PG_OUTCOME_IMPORT_EXC": (  # ``_pg_learning_dualwrite`` import
        "_pg_read_pending_patterns",
        "_pg_read_coverage_patterns",
        "_pg_read_outcomes_since",
        "_pg_reject_learning_pattern",
        "_pg_discharge_learning_pattern",
        "_pg_put_learning_pattern_status",
        "_pg_read_pattern_floors",
        "_pg_read_spawn_facts",
        "_pg_read_pattern_evidence",
    ),
    "_PG_LOOP_IMPORT_EXC": (  # ``_pg_dual_write_daemon`` import
        "_pg_connect",
        "_pg_write_loop_event",
        "_pg_write_corpus_audit",
        "get_proposal_status_label_state",
        "_pg_write_spawn_manifest",
        "_pg_count_spawn_manifest",
        "_pg_write_trial_ledger_row",
    ),
    None: _TRIAL_LEDGER_SEAMS,
}

# The loop-event helper call and its subprocess leg live on ``daemon_cycle.loop_emit``.
_LOOP_EMIT_SEAMS = ("_invoke_pg_helper", "_invoke_pg_helper_subprocess")
# The status-agnostic coverage read, which the discharge part and the parked guard's CLI arm
# both read on ``daemon_cycle_parts.parked_guard``.
_PARKED_GUARD_SEAMS = ("get_coverage_rows_by_agent",)
# The clock, which daemon_cycle.py and its parts read on ``daemon_cycle.clock``.
_CLOCK_SEAMS = ("_get_utc_now",)
# The install root, read on ``daemon_cycle.install_tree``.
_INSTALL_TREE_SEAMS = ("_INSTALL_ROOT",)
# The current cycle's spend ledger, read and replaced on ``daemon_cycle.spend_ledger``.
_SPEND_LEDGER_SEAMS = ("_CYCLE_LEDGER",)

_AVAILABILITY_FLAGS = ("HAS_PG_LOOP_WRITE", "HAS_PG_PATTERN_READ", "HAS_PG_OUTCOME_READ")

# a loaded host stalls one connect past any single budget → a wide budget, a few attempts
CONNECT = SimpleNamespace(ATTEMPTS=3, TIMEOUT_S=10)


def get_seam_owner(name: str) -> ModuleType:
    """The module a test patches ``name`` on: ``daemon_cycle.pg_access`` for a name the guarded
    PG imports bind there (on either leg), ``daemon_cycle.lib_access`` for the trial engine and
    its import exception, ``daemon_cycle.loop_emit`` for the loop-event helper call,
    ``daemon_cycle_parts.parked_guard`` for the coverage read, ``daemon_cycle.clock`` for the
    clock, ``daemon_cycle.install_tree`` for the install root, ``daemon_cycle.spend_ledger`` for
    the cycle's spend ledger, ``daemon_cycle.trial_ledger`` and ``daemon_cycle.aa_ledger`` for the
    three ledger reads daemon_cycle reads there, else ``daemon_cycle`` itself.

    A by-name patch helper routes through this, so a PG seam is never patched as a dead
    attribute of ``daemon_cycle`` while the one ``daemon_cycle`` reads stays live.
    """
    dc = sys.modules["daemon_cycle"]
    if name in _LOOP_EMIT_SEAMS:
        loop_emit: ModuleType = dc.loop_emit
        return loop_emit
    if name in _CLOCK_SEAMS:
        clock: ModuleType = dc.clock
        return clock
    if name in _INSTALL_TREE_SEAMS:
        install_tree: ModuleType = dc.install_tree
        return install_tree
    if name in _SPEND_LEDGER_SEAMS:
        spend_ledger: ModuleType = dc.spend_ledger
        return spend_ledger
    if name in _TRIAL_LEDGER_SEAMS:
        trial_ledger: ModuleType = dc.trial_ledger
        return trial_ledger
    if name in _AA_LEDGER_SEAMS:
        aa_ledger: ModuleType = dc.aa_ledger
        return aa_ledger
    if name in _PARKED_GUARD_SEAMS:
        parked_guard: ModuleType = sys.modules["daemon_cycle_parts.parked_guard"]
        return parked_guard
    if name in dc.lib_access.__all__:
        lib_access: ModuleType = dc.lib_access
        return lib_access
    owner: ModuleType = dc.pg_access if name in dc.pg_access.__all__ else dc
    return owner


def seal_pg_reach(testcase: unittest.TestCase) -> list[str]:
    """Turn every ``daemon_cycle`` PG path off for one test and record any reach.

    Flags off skip the gated stages; the helper-subprocess fallback is pointed
    at an absent file so a flags-off loop emit skips on every install; each
    connect, read, write and fork seam is replaced by a refusal that records its
    name and raises. Callers assert the returned list empty after the run.

    A seam of an import that succeeded must exist — a renamed seam fails here
    instead of being patched as a dead attribute while the real one stays live.
    The flags and the import seams are patched on ``daemon_cycle.pg_access``, the
    module ``daemon_cycle`` reads them from; the helper path and its subprocess leg on
    ``daemon_cycle.loop_emit``; the live-trial reads on ``daemon_cycle.trial_ledger``.
    """
    dc = sys.modules["daemon_cycle"]
    pg = dc.pg_access
    reach: list[str] = []
    absent_dir = tempfile.TemporaryDirectory()
    testcase.addCleanup(absent_dir.cleanup)
    _patch(testcase, dc.loop_emit, "PG_DUAL_WRITE_HELPER", Path(absent_dir.name) / "absent-helper.py")
    _patch(
        testcase,
        dc.loop_emit,
        "_invoke_pg_helper_subprocess",
        _get_refusal(reach, "_invoke_pg_helper_subprocess"),
    )
    for flag in _AVAILABILITY_FLAGS:
        _patch(testcase, pg, flag, False)
    for import_exc_name, names in _SEAMS.items():
        owner = dc.trial_ledger if import_exc_name is None else pg
        is_unbound = import_exc_name is not None and getattr(pg, import_exc_name) is not None
        for name in names:
            if not is_unbound and not hasattr(owner, name):
                raise AssertionError(
                    f"PG seal seam missing on {owner.__name__}: {name} — "
                    "renamed or removed; update _pg_seal's seam list"
                )
            _patch(testcase, owner, name, _get_refusal(reach, name), create=is_unbound)
    return reach


def set_install_tree(testcase: unittest.TestCase) -> None:
    """Point ``daemon_cycle.install_tree._INSTALL_ROOT`` at a fresh temp code tree for one test.

    The tree's rendered ``config.toml`` declares the tree itself as ``[paths].root``,
    so the install-identity check passes as at an install; the data root stays
    wherever the test points ``GA_DATA_ROOT``.
    """
    tree = tempfile.TemporaryDirectory()
    testcase.addCleanup(tree.cleanup)
    root = Path(tree.name)
    put_install_config(root, root)
    _patch(testcase, sys.modules["daemon_cycle"].install_tree, "_INSTALL_ROOT", root)


def create_trial_ledger_table(db_path: Path) -> None:
    """core.autoagent_trial_ledger in the stand-in's file, its columns read off the Prisma model."""
    import _pg_stub_backend as stub

    columns = stub._get_model_columns("AutoagentTrialLedger")
    declared = ", ".join(
        "id INTEGER PRIMARY KEY" if column == "id" else f"{column} TEXT" for column in columns
    )
    with closing(sqlite3.connect(db_path)) as db:
        db.execute(f"CREATE TABLE autoagent_trial_ledger ({declared}, UNIQUE(dedupe_key))")
        db.commit()


def create_live_trial(
    db_path: Path, proposal_id: int, agent: str, *, is_decided: bool = False
) -> None:
    """A live pre-registration naming ``proposal_id``; ``is_decided`` adds its decision row."""
    import _pg_stub_backend as stub

    event = stub.get_trial_ledger().EVENT
    trial_key = f"{proposal_id:064x}"
    rows = [
        (
            trial_key,
            agent,
            event.LIVE_PREREGISTRATION,
            json.dumps({"proposal_id": proposal_id}),
            trial_key,
        )
    ]
    if is_decided:
        rows.append((trial_key, agent, event.LIVE_DECISION, "{}", f"{trial_key}:decision"))
    with closing(sqlite3.connect(db_path)) as db:
        db.executemany(
            "INSERT INTO autoagent_trial_ledger (trial_key, agent, event, payload, dedupe_key)"
            " VALUES (?, ?, ?, ?, ?)",
            rows,
        )
        db.commit()


def put_install_config(root: Path, declared: Path) -> None:
    """The install's rendered config.toml in `root`, declaring `declared` as its [paths].root."""
    (root / "config.toml").write_text(f'[paths]\nroot = "{declared}"\n', encoding="utf-8")


def read_canary(path: Path) -> object:
    """A canary file's body with its daemon seal checked and dropped; a bad seal shows as a key."""
    import daemon_signing

    body = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(body, dict) and "mac" in body:
        if not daemon_signing.verify_canary_file(path, path.stem):
            body["mac_unverified"] = True
        del body["mac"]
    return body


def _patch(
    testcase: unittest.TestCase,
    module: object,
    name: str,
    value: object,
    *,
    create: bool = False,
) -> None:
    patcher = mock.patch.object(module, name, value, create=create)
    patcher.start()
    testcase.addCleanup(patcher.stop)


def _get_refusal(reach: list[str], name: str):  # noqa: ANN202 — seam signatures differ
    def _refuse(*_args: object, **_kwargs: object) -> None:
        reach.append(name)
        raise AssertionError(f"PG reach from a sealed test: {name}")

    return _refuse


def get_ephemeral_connection() -> psycopg.Connection:
    """Connect to the suite-provisioned ephemeral cluster, else skip the calling class.

    Only a runner that starts its own cluster declares ``EPH_SOCKDIR`` / ``EPH_PORT``
    (``live-pg-ephemeral.bats``); every other run skips with a named reason. The
    database name is ``glass_atrium`` because the daemon's ``_connect()`` is wired to it.
    """
    sockdir = os.environ.get("EPH_SOCKDIR", "")
    if not sockdir:
        raise unittest.SkipTest(
            "no ephemeral cluster: EPH_SOCKDIR unset — run autoagent/test/live-pg-ephemeral.bats"
        )
    for name in ("PGHOSTADDR", "PGSERVICE"):
        if os.environ.get(name):
            raise unittest.SkipTest(
                f"{name} set: it redirects a libpq connect past the cluster host"
            )
    if os.environ.get("PGHOST") != sockdir:
        raise AssertionError(
            f"PGHOST={os.environ.get('PGHOST')!r} is not EPH_SOCKDIR={sockdir!r} — "
            "a libpq-default connect in the code under test would miss the ephemeral cluster"
        )
    import psycopg

    try:
        return get_connection("glass_atrium", host=sockdir, port=os.environ.get("EPH_PORT") or None)
    except psycopg.OperationalError as exc:
        raise unittest.SkipTest(f"ephemeral cluster unreachable: {exc}") from exc


def get_connection(dbname: str, **options: object) -> psycopg.Connection:
    """A connection to ``dbname``; only a timed-out attempt is retried, up to ``CONNECT.ATTEMPTS``.

    Any other refusal is raised at once, so a dead or misnamed cluster still fails loudly.
    """
    import psycopg

    attempts_left = CONNECT.ATTEMPTS
    while True:
        try:
            return psycopg.connect(dbname=dbname, connect_timeout=CONNECT.TIMEOUT_S, **options)
        except psycopg.errors.ConnectionTimeout:
            attempts_left -= 1
            if not attempts_left:
                raise
