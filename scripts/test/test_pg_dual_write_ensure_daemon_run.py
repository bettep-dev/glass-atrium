"""ensure_daemon_run in _pg_dual_write_daemon.py: insert the day's run row only when it has none.

The op serves a dispatch that generated no report of its own (an apply-only or aggregate-only
autoagent run, pushed by `_pg_push_autoagent_cycle.py --run-row-only`): it gives the apply-health
compose a row to fold into, and must never touch a row an earlier writing run left that day — a
wholesale upsert there would erase the patch-generation verdict and counts the compose preserves.
write_daemon_run keeps its wholesale upsert; both share one statement builder.

The helper's real SQL runs on sqlite through the shared psycopg stand-in
(scripts/test/_pg_stub_backend.py), as in the compose suite.

Run with:
    python3 -m pytest scripts/test/test_pg_dual_write_ensure_daemon_run.py -v
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import _pg_stub_backend as stub

_RUN_DATE = "2026-10-03"
_COLUMNS = (
    "run_date",
    "daemon_name",
    "started_at",
    "ended_at",
    "status",
    "cost_guard_state",
    "patches_count",
    "patches_apply_count",
    "patches_reject_count",
    "notes",
)
_RUN_ROW_ONLY = {
    "daemon_name": "autoagent",
    "run_date": _RUN_DATE,
    "started_at": "2026-10-03T09:00:00Z",
    "ended_at": "2026-10-03T09:01:00Z",
    "status": "partial",
    "cost_guard_state": "ok",
    "patches_count": 0,
    "patches_apply_count": 0,
    "patches_reject_count": 0,
    "notes": "run row only: apply-only dispatch, no patch generation",
}


def _make_db(tmp_path: Path) -> Path:
    db_path = tmp_path / "daemon_runs.sqlite"
    with closing(sqlite3.connect(db_path)) as db:
        db.execute(
            "CREATE TABLE daemon_runs (%s, UNIQUE (run_date, daemon_name))"
            % ", ".join("%s TEXT" % column for column in _COLUMNS)
        )
        db.commit()
    return db_path


def _read_rows(db_path: Path) -> list[dict]:
    with closing(sqlite3.connect(db_path)) as db:
        rows = db.execute("SELECT %s FROM daemon_runs" % ", ".join(_COLUMNS)).fetchall()
    return [dict(zip(_COLUMNS, row, strict=True)) for row in rows]


def test_an_absent_run_row_is_inserted(tmp_path: Path):
    db_path = _make_db(tmp_path)
    with stub.load_helper(db_path) as helper:
        helper.ensure_daemon_run(**_RUN_ROW_ONLY)

    (row,) = _read_rows(db_path)
    assert row["status"] == "partial"
    assert str(row["patches_count"]) == "0"
    assert row["notes"] == _RUN_ROW_ONLY["notes"]


def test_an_existing_run_row_keeps_its_generation_verdict_and_counts(tmp_path: Path):
    db_path = _make_db(tmp_path)
    earlier = {
        **_RUN_ROW_ONLY,
        "started_at": "2026-10-03T02:00:00Z",
        "ended_at": "2026-10-03T02:30:00Z",
        "status": "error",
        "cost_guard_state": "warn",
        "patches_count": 4,
        "patches_apply_count": 3,
        "patches_reject_count": 1,
        "notes": None,
    }
    with stub.load_helper(db_path) as helper:
        helper.write_daemon_run(**earlier)
        before = _read_rows(db_path)
        helper.ensure_daemon_run(**_RUN_ROW_ONLY)

    assert _read_rows(db_path) == before
    assert before[0]["status"] == "error"


def test_write_daemon_run_still_replaces_the_row(tmp_path: Path):
    db_path = _make_db(tmp_path)
    with stub.load_helper(db_path) as helper:
        helper.ensure_daemon_run(**_RUN_ROW_ONLY)
        # as the cycle's report push sends it: its own verdict and counts, and empty notes
        helper.write_daemon_run(**{**_RUN_ROW_ONLY, "status": "ok", "patches_count": 2, "notes": ""})

    (row,) = _read_rows(db_path)
    assert (row["status"], str(row["patches_count"])) == ("ok", "2")
    # the run-row-only mark is gone with the row it marked
    assert row["notes"] == ""


def test_a_write_that_sends_no_notes_keeps_the_notes_the_row_had(tmp_path: Path):
    """Why the cycle's report push sends its notes: the upsert updates only the columns a write
    names, so a run-row-only record's mark would outlive the cycle that replaced its row."""
    db_path = _make_db(tmp_path)
    without_notes = {key: value for key, value in _RUN_ROW_ONLY.items() if key != "notes"}
    with stub.load_helper(db_path) as helper:
        helper.ensure_daemon_run(**_RUN_ROW_ONLY)
        helper.write_daemon_run(**{**without_notes, "status": "ok", "patches_count": 2})

    (row,) = _read_rows(db_path)
    assert row["status"] == "ok"
    assert row["notes"] == _RUN_ROW_ONLY["notes"]


def test_the_op_is_dispatchable_on_the_same_table():
    with stub.load_helper(Path("/nonexistent/never-opened.sqlite")) as helper:
        assert helper.OP_TABLE["ensure_daemon_run"] == (helper.ensure_daemon_run, "core.daemon_runs")
