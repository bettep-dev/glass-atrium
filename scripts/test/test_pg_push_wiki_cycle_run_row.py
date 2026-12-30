"""The wiki job's run row after both of its steps have written it.

The nightly wiki job runs two scripts that share one core.daemon_runs row, keyed by run date and
daemon name: wiki-daily-compile.sh records its own verdict (ok, partial, error or quota_exceeded),
then wiki-daemon-cycle.sh pushes its report through _pg_push_wiki_cycle.py. The second push must
fold into the row, never replace it: the row keeps the worse of the two statuses and the first
start time, and ends when the second step's last stage ended.

Four layers are exercised, each through the code that ships:

  - the two steps in order — the compile step's envelope through the helper's CLI, then the real
    pusher as a subprocess — and the row they leave;
  - the second step's wrapper with one of its stages broken, and the row it leaves;
  - the pusher's own status for one report (_aggregate);
  - the writer's merge_daemon_run over every pair of stored and incoming status.

The helper's real SQL runs on sqlite through the shared psycopg stand-in
(scripts/test/_pg_stub_backend.py), as in the compose suite. What that cannot show is stated in
the stand-in's own header: the enum-typed status column, the timestamptz comparison of the two
start times and the driver's type adaptation need a live PostgreSQL.

Run with:
    python3 -m pytest scripts/test/test_pg_push_wiki_cycle_run_row.py -v
"""

from __future__ import annotations

import importlib.util
import itertools
import json
import re
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path

import pytest

import _pg_stub_backend as stub

_SCRIPTS_ROOT = Path(__file__).resolve().parent.parent
_HELPER = _SCRIPTS_ROOT / "_pg_dual_write_daemon.py"
_PUSHER = _SCRIPTS_ROOT / "_pg_push_wiki_cycle.py"
_SCHEMA = _SCRIPTS_ROOT.parent / "monitor" / "prisma" / "schema.prisma"

_TIMEOUT_S = 30
_DAEMON = "wiki"
_RUN_DATE = "2026-01-05"
_TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
_COMPILE_STARTED_AT = "2026-01-05T04:50:00Z"
_COMPILE_ENDED_AT = "2026-01-05T04:53:20Z"
_CYCLE_STARTED_AT = "2026-01-05T04:53:25Z"
# When the cycle stage wrote its report: seconds after the second step started, long before its
# last stage ends.
_REPORT_GENERATED_AT = "2026-01-05T04:53:26.000Z"
_COMPILE_NOTES = "wiki-daily-compile aborted: fixture"
# Named CLI code for an argument the writer refuses (helper header exit-semantics table).
_EXIT_CALLER_CONTRACT = 6
# Mildest first. Stated here independently of the helper and pinned against it, so a reordering
# in one place goes red instead of silently agreeing with itself.
_SEVERITY = ("ok", "partial", "quota_exceeded", "error")


def _make_db(root: Path) -> Path:
    db_path = root / "daemon_runs.sqlite"
    stub.create_daemon_runs_table(db_path)
    return db_path


@pytest.fixture
def pg_shim(tmp_path: Path) -> dict[str, str]:
    """PYTHONPATH-prepended psycopg stand-in plus the sqlite file it writes to."""
    return stub.create_subprocess_env(tmp_path, _make_db(tmp_path))


def _read_row(env: dict[str, str]) -> dict:
    (row,) = stub.read_daemon_runs(env[stub.SQLITE_PATH_ENV])
    return row


def _run_helper(env: dict[str, str], op: str, args: dict):
    return subprocess.run(
        [sys.executable, str(_HELPER)],
        input=json.dumps({"op": op, "args": args}),
        text=True,
        capture_output=True,
        timeout=_TIMEOUT_S,
        env=env,
        check=False,
    )


def _write_compile_row(env: dict[str, str], status: str) -> None:
    """The run row as wiki-daily-compile.sh writes it: a wholesale write_daemon_run."""
    result = _run_helper(
        env,
        "write_daemon_run",
        {
            "daemon_name": _DAEMON,
            "run_date": _RUN_DATE,
            "started_at": _COMPILE_STARTED_AT,
            "ended_at": _COMPILE_ENDED_AT,
            "status": status,
            "compiled_count": 0,
            "compiled_total": 2,
            "notes": _COMPILE_NOTES,
        },
    )
    assert result.returncode == 0, result.stderr


def _make_report(**overrides: object) -> dict:
    """A second-step report with nothing wrong in it: no call failed and no link was dead."""
    report: dict = {
        "cycle_date": _RUN_DATE,
        "generated_at": _REPORT_GENERATED_AT,
        "true_backlog": 0,
        "force_index_result": {"mode": "real", "exit_code": 0, "duration_sec": 1.5},
        "dedup_proposals": {"proposals": [], "errors": [], "llm_errors": {}},
        "deadlink_fixes": [],
        "deadlink_dryrun": [],
        "deadlink_errors": [],
    }
    report.update(overrides)
    return report


def _push_cycle_report(env: dict[str, str], tmp_path: Path, report: dict) -> None:
    """Run the second step's real pusher on one report file."""
    out_path = tmp_path / "wiki-report.json"
    out_path.write_text(json.dumps(report), encoding="utf-8")
    result = subprocess.run(
        [sys.executable, str(_PUSHER)],
        text=True,
        capture_output=True,
        timeout=_TIMEOUT_S,
        env={
            **env,
            "OUT_PATH": str(out_path),
            "CYCLE_DATE": _RUN_DATE,
            "CYCLE_STARTED_AT": _CYCLE_STARTED_AT,
        },
        check=False,
    )
    assert result.returncode == 0, result.stderr


def _utc_now() -> str:
    return datetime.now(UTC).strftime(_TIMESTAMP_FORMAT)


def _load_pusher():
    spec = importlib.util.spec_from_file_location("_pg_push_wiki_cycle__under_test", _PUSHER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# --- the two steps in order ------------------------------------------------


_DEAD_LINK_ERROR = {"deadlink_errors": ["fixture failure"]}


@pytest.mark.parametrize(
    ("compile_status", "report_overrides", "expected"),
    [
        pytest.param("error", {}, "error", id="failed compile, clean second step"),
        pytest.param("quota_exceeded", {}, "quota_exceeded", id="usage limit, clean second step"),
        pytest.param("ok", {}, "ok", id="two clean steps"),
        pytest.param("ok", _DEAD_LINK_ERROR, "partial", id="clean compile, degraded second step"),
        pytest.param(
            "quota_exceeded", _DEAD_LINK_ERROR, "quota_exceeded", id="usage limit, degraded step"
        ),
        pytest.param("error", _DEAD_LINK_ERROR, "error", id="failed compile, degraded second step"),
    ],
)
def test_the_row_keeps_the_worse_status_of_the_two_steps(
    pg_shim: dict[str, str],
    tmp_path: Path,
    compile_status: str,
    report_overrides: dict,
    expected: str,
):
    _write_compile_row(pg_shim, compile_status)

    _push_cycle_report(pg_shim, tmp_path, _make_report(**report_overrides))

    assert _read_row(pg_shim)["status"] == expected


def test_the_row_spans_the_first_start_to_the_end_of_the_second_step(
    pg_shim: dict[str, str], tmp_path: Path
):
    _write_compile_row(pg_shim, "ok")
    before = _utc_now()

    _push_cycle_report(pg_shim, tmp_path, _make_report())

    row = _read_row(pg_shim)
    assert row["started_at"] == _COMPILE_STARTED_AT
    # The end is read from the clock once the stages are over, never from the report: the report
    # is stamped when its first stage writes it.
    assert before <= row["ended_at"] <= _utc_now()


def test_the_second_step_keeps_what_the_compile_step_recorded(
    pg_shim: dict[str, str], tmp_path: Path
):
    _write_compile_row(pg_shim, "error")

    _push_cycle_report(pg_shim, tmp_path, _make_report(deadlink_fixes=[{"note": "a"}]))

    row = _read_row(pg_shim)
    assert (str(row["compiled_count"]), str(row["compiled_total"])) == ("0", "2")
    assert row["notes"] == _COMPILE_NOTES
    assert str(row["deadlinks_count"]) == "1"


def test_a_second_step_with_no_compile_row_writes_its_own(
    pg_shim: dict[str, str], tmp_path: Path
):
    _push_cycle_report(pg_shim, tmp_path, _make_report())

    row = _read_row(pg_shim)
    assert (row["status"], row["started_at"]) == ("ok", _CYCLE_STARTED_AT)


# --- the second step's wrapper ---------------------------------------------

# What the wrapper and its three stages load, copied so that a stage can be broken. The lock helper
# stays out: the wrapper runs without it.
_STORE_FILES = (
    *("scripts/wiki-daemon-cycle.sh", "scripts/wiki_daemon_cycle.py"),
    *("scripts/wiki-dedup.sh", "scripts/wiki_dedup.py"),
    *("scripts/wiki-deadlinks.sh", "scripts/wiki_deadlinks.py"),
    *("scripts/_pg_push_wiki_cycle.py", "scripts/_pg_dual_write_daemon.py"),
    *("scripts/lib/ga-python.sh", "scripts/lib/wiki-compile-lock.sh"),
    "scripts/lib/claude-auth-env.sh",
)


@pytest.fixture
def store(tmp_path: Path) -> Path:
    """An install's scripts/ and hooks/ over an empty wiki, with an index sync that succeeds."""
    root = tmp_path / "store"
    (root / "scripts" / "lib").mkdir(parents=True)
    for name in _STORE_FILES:
        shutil.copy2(_SCRIPTS_ROOT.parent / name, root / name)
    shutil.copytree(
        _SCRIPTS_ROOT.parent / "hooks", root / "hooks", ignore=shutil.ignore_patterns("test*")
    )
    for name in ("raw", "notes"):
        (root / "wiki" / name).mkdir(parents=True)
    _write_script(root / "scripts" / "wiki-sync.sh", "#!/bin/sh\nexit 0\n")
    return root


def _write_script(path: Path, body: str) -> None:
    path.write_text(body, encoding="utf-8")
    path.chmod(0o755)


def _run_cycle_wrapper(env: dict[str, str], store: Path, *args: str) -> dict:
    """Run the second step's wrapper on the store and return the run row it leaves."""
    result = subprocess.run(
        ["bash", str(store / "scripts" / "wiki-daemon-cycle.sh"), *args],
        text=True,
        capture_output=True,
        timeout=_TIMEOUT_S,
        env={
            **env,
            "HOME": str(store),
            "GA_DATA_ROOT": str(store),
            "WIKI_ROOT": str(store / "wiki"),
            "WIKI_DAEMON_PYTHON_BIN": sys.executable,
            "WIKI_DAEMON_CLAUDE_BIN": "/usr/bin/false",
        },
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "PG_PUSH end rc=0" in result.stderr, result.stderr
    return _read_row(env)


def _crash_cycle(scripts: Path) -> None:
    (scripts / "wiki_daemon_cycle.py").write_text("raise SystemExit(1)\n", encoding="utf-8")


def _crash_dedup(scripts: Path) -> None:
    (scripts / "wiki_dedup.py").write_text("raise SystemExit(1)\n", encoding="utf-8")


def _fail_index_sync(scripts: Path) -> None:
    _write_script(scripts / "wiki-sync.sh", "#!/bin/sh\nexit 7\n")


def _skip_database_mirror(scripts: Path) -> None:
    _write_script(scripts / "wiki-sync.sh", "#!/bin/sh\nexit 5\n")


def _disable_index_sync(scripts: Path) -> None:
    (scripts / "wiki-sync.sh").chmod(0o644)


def _disable_dedup(scripts: Path) -> None:
    (scripts / "wiki-dedup.sh").chmod(0o644)


def _disable_deadlinks(scripts: Path) -> None:
    (scripts / "wiki-deadlinks.sh").chmod(0o644)


@pytest.mark.parametrize(
    ("break_stage", "mode", "expected"),
    [
        pytest.param(None, "--full-cycle", "ok", id="every stage ran"),
        pytest.param(_crash_cycle, "--full-cycle", "partial", id="cycle stage wrote no part"),
        pytest.param(_crash_dedup, "--full-cycle", "partial", id="duplicate check wrote no part"),
        pytest.param(_disable_dedup, "--full-cycle", "partial", id="duplicate check not executable"),
        pytest.param(_disable_deadlinks, "--full-cycle", "partial", id="link scan not executable"),
        pytest.param(_crash_cycle, "--cycle-only", "partial", id="only stage failed, no report"),
        pytest.param(_crash_cycle, "--dedup-only", "ok", id="broken stage was not asked for"),
        pytest.param(_fail_index_sync, "--full-cycle", "partial", id="index sync failed"),
        pytest.param(_skip_database_mirror, "--full-cycle", "partial", id="nothing mirrored"),
        pytest.param(_disable_index_sync, "--full-cycle", "partial", id="index sync skipped"),
        pytest.param(_fail_index_sync, "--skip-sync", "ok", id="index sync switched off"),
    ],
)
def test_a_stage_that_was_asked_for_and_failed_makes_the_run_partial(
    pg_shim: dict[str, str], store: Path, break_stage, mode: str, expected: str
):
    if break_stage:
        break_stage(store / "scripts")

    assert _run_cycle_wrapper(pg_shim, store, mode)["status"] == expected


@pytest.mark.parametrize(
    ("mode", "is_end_moved"),
    [
        pytest.param("--full-cycle", True, id="whole second step"),
        pytest.param("--cycle-only", False, id="cycle stage alone"),
        pytest.param("--dedup-only", False, id="duplicate check alone"),
        pytest.param("--deadlinks-only", False, id="link scan alone"),
    ],
)
def test_only_the_whole_second_step_moves_the_end_of_a_stored_run(
    pg_shim: dict[str, str], store: Path, mode: str, is_end_moved: bool
):
    _run_cycle_wrapper(pg_shim, store, "--full-cycle")
    with closing(sqlite3.connect(pg_shim[stub.SQLITE_PATH_ENV])) as db:
        db.execute("UPDATE daemon_runs SET ended_at = ?", (_COMPILE_ENDED_AT,))
        db.commit()

    row = _run_cycle_wrapper(pg_shim, store, mode)

    assert (row["ended_at"] != _COMPILE_ENDED_AT) == is_end_moved


def test_a_single_stage_run_with_no_stored_row_records_its_own_end(
    pg_shim: dict[str, str], store: Path
):
    before = _utc_now()

    row = _run_cycle_wrapper(pg_shim, store, "--deadlinks-only")

    assert before <= row["ended_at"] <= _utc_now()


# --- the second step's own status ------------------------------------------


def _dedup(**fields: object) -> dict:
    """The duplicate check's part of the report; llm_errors is its failed calls by error class."""
    return {"dedup_proposals": {"proposals": [], "errors": [], **fields}}


_CALL_LIMIT_NOTICE = "cost-guard: LLM call limit 5 reached; 3 pairs not LLM-verified (drain next cycle)"


@pytest.mark.parametrize(
    ("overrides", "expected"),
    [
        pytest.param({}, "ok", id="clean report"),
        pytest.param(_DEAD_LINK_ERROR, "partial", id="dead-link error"),
        pytest.param(_dedup(llm_errors={"haiku-exit-1": 2}), "partial", id="model call failed"),
        pytest.param(_dedup(llm_errors={"auth": 1}), "partial", id="model call could not log in"),
        pytest.param(
            _dedup(llm_errors={}, errors=[_CALL_LIMIT_NOTICE], not_verified=3),
            "ok",
            id="pairs past the call limit, no failed call",
        ),
        pytest.param(_dedup(), "ok", id="duplicate check with no failed-call count"),
        pytest.param({"dedup_proposals": None}, "ok", id="no duplicate check in this report"),
    ],
)
def test_the_second_step_status_for_one_report(overrides: dict, expected: str):
    pusher = _load_pusher()

    assert pusher._aggregate(_make_report(**overrides), "")["status"] == expected


# --- the writer's merge ----------------------------------------------------


def _merge_args(status: str, started_at: str = _CYCLE_STARTED_AT) -> dict:
    return {
        "daemon_name": _DAEMON,
        "run_date": _RUN_DATE,
        "started_at": started_at,
        "ended_at": "2026-01-05T04:55:00Z",
        "status": status,
        "deadlinks_count": 0,
        "dedup_count": 0,
    }


def _seed(db_path: Path, status: str, started_at: str = _COMPILE_STARTED_AT) -> None:
    with closing(sqlite3.connect(db_path)) as db:
        db.execute(
            "INSERT INTO daemon_runs (run_date, daemon_name, started_at, ended_at, status)"
            " VALUES (?, ?, ?, ?, ?)",
            (_RUN_DATE, _DAEMON, started_at, _COMPILE_ENDED_AT, status),
        )
        db.commit()


def test_the_merge_keeps_the_worse_status_for_every_pair(tmp_path: Path):
    for stored, incoming in itertools.product(_SEVERITY, repeat=2):
        pair_dir = tmp_path / ("%s_then_%s" % (stored, incoming))
        pair_dir.mkdir()
        db_path = _make_db(pair_dir)
        _seed(db_path, stored)

        with stub.load_helper(db_path) as helper:
            helper.merge_daemon_run(**_merge_args(incoming))

        worse = max(stored, incoming, key=_SEVERITY.index)
        assert stub.read_daemon_runs(db_path)[0]["status"] == worse, (stored, incoming)


def test_the_merge_keeps_a_stored_status_outside_the_order(tmp_path: Path):
    db_path = _make_db(tmp_path)
    _seed(db_path, "stale")

    with stub.load_helper(db_path) as helper:
        helper.merge_daemon_run(**_merge_args("error"))

    assert stub.read_daemon_runs(db_path)[0]["status"] == "stale"


def test_the_merge_takes_an_earlier_start_and_keeps_an_earlier_stored_one(tmp_path: Path):
    earlier, later = "2026-01-05T04:00:00Z", "2026-01-05T05:00:00Z"
    for stored, incoming in ((earlier, later), (later, earlier)):
        pair_dir = tmp_path / ("stored_%s" % stored.replace(":", ""))
        pair_dir.mkdir()
        db_path = _make_db(pair_dir)
        _seed(db_path, "ok", started_at=stored)

        with stub.load_helper(db_path) as helper:
            helper.merge_daemon_run(**_merge_args("ok", started_at=incoming))

        assert stub.read_daemon_runs(db_path)[0]["started_at"] == earlier, (stored, incoming)


def test_the_merge_refuses_a_status_outside_the_order(pg_shim: dict[str, str]):
    _write_compile_row(pg_shim, "ok")
    before = _read_row(pg_shim)

    result = _run_helper(pg_shim, "merge_daemon_run", _merge_args("apply_failed"))

    assert result.returncode == _EXIT_CALLER_CONTRACT
    assert "pg_write=refused" in result.stderr
    assert _read_row(pg_shim) == before


def test_the_severity_order_is_declared_once_and_names_stored_labels_only():
    with stub.load_helper(Path("/nonexistent/never-opened.sqlite")) as helper:
        assert helper.DAEMON_STATUS_SEVERITY == _SEVERITY
        assert helper.OP_TABLE["merge_daemon_run"] == (helper.merge_daemon_run, "core.daemon_runs")

    enum = re.search(
        r"^enum DaemonStatus \{$(.*?)^\}$", _SCHEMA.read_text(encoding="utf-8"), re.M | re.S
    )
    assert enum, "DaemonStatus enum not found in the Prisma schema"
    labels = set(re.findall(r"^\s+(\w+)\s*$", enum.group(1), re.M))
    assert set(_SEVERITY) <= labels
