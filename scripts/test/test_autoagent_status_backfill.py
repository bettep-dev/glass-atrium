"""Behavior pins for scripts/autoagent-status-backfill.py.

The backfill flips the pending row an applied line names, never another row of
the log file's day. It acts on an apply record, not a review verdict, so it
stamps its own actor and leaves reviewed_at as found (column contract:
monitor/prisma/schema.prisma → AutoagentProposal.reviewedAt). Every log goes
through the script's own reader and the shared psycopg stand-in, so the script's
real SQL text is evaluated by a real SQL engine.

Run with:
    python3 -m pytest scripts/test/test_autoagent_status_backfill.py -v
"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from contextlib import closing
from datetime import date
from pathlib import Path
from types import ModuleType, SimpleNamespace

import _pg_stub_backend as stub
import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "autoagent-status-backfill.py"

# sqlite's default date adapter is deprecated → the same ISO text, bound explicitly.
sqlite3.register_adapter(date, date.isoformat)

_FILE_DAY = "2026-09-14"
_LOG_NAME = "autoagent-applied-%s.jsonl" % _FILE_DAY
_LABEL = "완료 보고 전 검증 누락"
_TARGET = "agents/glass-atrium-dev-python.md"

# One label and target, two cycles: proposal 4198 waited, 4210 is of the file's day.
_STORED = {4198: ("2026-09-08", _LABEL, _TARGET), 4210: (_FILE_DAY, _LABEL, _TARGET)}
_OLDER = {"proposal_id": "4198", "cycle_date": "2026-09-08"}

_MODES = pytest.mark.parametrize(
    "dry_run", [pytest.param(False, id="update"), pytest.param(True, id="dry-run")]
)


@pytest.fixture
def backfill(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> ModuleType:
    """The backfill script imported against the stand-in psycopg surface."""
    psycopg = SimpleNamespace(Error=stub.Error, OperationalError=stub.OperationalError)
    monkeypatch.setitem(sys.modules, "psycopg", psycopg)
    monkeypatch.setenv("GA_DATA_ROOT", str(tmp_path / "data"))

    spec = importlib.util.spec_from_file_location("status_backfill_writer_pin", _SCRIPT)
    assert spec is not None and spec.loader is not None, _SCRIPT
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _seed_proposals(
    db_path: Path,
    older_status: str = "pending",
    reviewed_by: str | None = None,
    reviewed_at: str | None = None,
) -> None:
    """Both stored proposals; the arguments shape the older one, 4210 is pending."""
    stub.create_proposals_table(db_path)
    review = {4198: (older_status, reviewed_by, reviewed_at)}
    with closing(sqlite3.connect(db_path)) as db:
        db.executemany(
            "INSERT INTO autoagent_proposals (id, cycle_date, pattern_label, target_file,"
            " target_agent, status, reviewed_by, reviewed_at)"
            " VALUES (?, ?, ?, ?, 'glass-atrium-dev-python', ?, ?, ?)",
            [
                (row_id, *key, *review.get(row_id, ("pending", None, None)))
                for row_id, key in _STORED.items()
            ],
        )
        db.commit()


def _get_statuses(db_path: Path) -> dict[int, str]:
    with closing(sqlite3.connect(db_path)) as db:
        return dict(db.execute("SELECT id, status FROM autoagent_proposals"))


def _write_applied_log(backfill: ModuleType, lines: list[dict[str, str]]) -> None:
    """The file day's log, one applied line per entry; an entry adds or replaces fields."""
    reports = Path(backfill.REPORTS_DIR)
    reports.mkdir(parents=True)
    base = {"status": "applied", "pattern_label": _LABEL, "target_file": _TARGET}
    (reports / _LOG_NAME).write_text(
        "".join(json.dumps({**base, **line}) + "\n" for line in lines), encoding="utf-8"
    )


def _run_backfill(backfill: ModuleType, db_path: Path, dry_run: bool) -> dict:
    tuples, _files_scanned, _lines_skipped = backfill._collect_applied_tuples(None)
    with stub.create_connection(db_path) as conn:
        stats = backfill._apply_updates(conn, tuples, dry_run=dry_run, verbose=False)
        conn.commit()
    return stats


@_MODES
@pytest.mark.parametrize(
    ("lines", "named"),
    [
        pytest.param([_OLDER], [4198], id="older-proposal-beside-one-of-the-file-day"),
        pytest.param(
            [{"proposal_id": "", "cycle_date": "2026-09-08"}],
            [4198],
            id="cycle-date-without-an-id",
        ),
        pytest.param([{}], [4210], id="neither-id-nor-cycle-date"),
        pytest.param(
            [{**_OLDER, "cycle_date": _FILE_DAY}], [], id="id-stored-under-another-date"
        ),
        pytest.param(
            [{**_OLDER, "pattern_label": "테스트 없이 완료 선언"}],
            [],
            id="id-stored-under-another-label",
        ),
        pytest.param(
            [{**_OLDER, "target_file": "agents/glass-atrium-dev-shell.md"}],
            [],
            id="id-stored-under-another-target",
        ),
        pytest.param(
            [
                {"proposal_id": "4205", "cycle_date": _FILE_DAY},
                {"proposal_id": "4210", "cycle_date": _FILE_DAY},
            ],
            [4210],
            id="two-ids-on-one-date-label-and-target",
        ),
    ],
)
def test_only_the_row_an_applied_line_names_is_marked(
    backfill: ModuleType,
    tmp_path: Path,
    lines: list[dict[str, str]],
    named: list[int],
    dry_run: bool,
) -> None:
    db_path = tmp_path / "proposals.sqlite"
    _seed_proposals(db_path)
    _write_applied_log(backfill, lines)

    stats = _run_backfill(backfill, db_path, dry_run)

    marked = [] if dry_run else named
    assert [row["id"] for row in stats["updated_ids"]] == named, stats
    assert stats["no_match"] == len(lines) - len(named), stats
    assert _get_statuses(db_path) == {
        row_id: "applied" if row_id in marked else "pending" for row_id in _STORED
    }


@_MODES
def test_a_named_row_that_is_not_pending_changes_nothing(
    backfill: ModuleType, tmp_path: Path, dry_run: bool
) -> None:
    db_path = tmp_path / "proposals.sqlite"
    _seed_proposals(db_path, older_status="rejected")
    _write_applied_log(backfill, [_OLDER])

    stats = _run_backfill(backfill, db_path, dry_run)

    assert (stats["rows_updated"], stats["no_match"]) == (0, 1), stats
    assert _get_statuses(db_path) == {4198: "rejected", 4210: "pending"}


@pytest.mark.parametrize(
    "line",
    [
        pytest.param({"proposal_id": "4198"}, id="id-without-a-cycle-date"),
        pytest.param(
            {"proposal_id": "4198", "cycle_date": "2026-09-31"}, id="impossible-date"
        ),
    ],
)
def test_a_line_without_a_readable_cycle_date_is_skipped_and_named(
    backfill: ModuleType, capsys: pytest.CaptureFixture[str], line: dict[str, str]
) -> None:
    _write_applied_log(backfill, [line])

    tuples, _files_scanned, lines_skipped = backfill._collect_applied_tuples(None)

    assert (tuples, lines_skipped) == ([], 1)
    assert "%s:1 " % _LOG_NAME in capsys.readouterr().err


@pytest.mark.parametrize(
    ("prior_reviewed_by", "prior_reviewed_at"),
    [
        pytest.param(None, None, id="row-never-reviewed"),
        pytest.param(
            "monitor-user", "2026-09-13 21:07:44", id="row-carrying-an-earlier-review"
        ),
    ],
)
def test_applied_row_names_the_backfill_actor_and_keeps_its_reviewed_at(
    backfill: ModuleType,
    tmp_path: Path,
    prior_reviewed_by: str | None,
    prior_reviewed_at: str | None,
) -> None:
    db_path = tmp_path / "proposals.sqlite"
    _seed_proposals(
        db_path, reviewed_by=prior_reviewed_by, reviewed_at=prior_reviewed_at
    )
    _write_applied_log(backfill, [_OLDER])

    stats = _run_backfill(backfill, db_path, dry_run=False)

    assert stats["rows_updated"] == 1, stats
    columns = ("status", "reviewed_by", "reviewed_at")
    assert stub.read_proposal(db_path, _STORED[4198], columns) == {
        "status": "applied",
        "reviewed_by": backfill._BACKFILL_ACTOR,
        "reviewed_at": prior_reviewed_at,
    }
