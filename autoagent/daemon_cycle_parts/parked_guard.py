"""The parked-pattern apply guard: before an apply, the check that a proposal's covering pattern
rows are still open, the write that moves a proposal whose rows were parked to 'unadjudicated',
and the CLI arm the apply stage calls for one JSON verdict line. With them, the status-agnostic
read of the stored pattern rows by agent that the guard classifies against.

Split out of daemon_cycle.py, which imports the names it calls from here and re-exports the ones
tests read there. The PG names are read through `pg_access` by attribute at call time, so a
test's patch of `daemon_cycle.pg_access.X` reaches this part. Nothing here reads a daemon_cycle
global. The CLI arm calls the read and the write by this module's bindings: a test that replaces
either for the arm replaces it here, on `daemon_cycle_parts.parked_guard`. The callers that stay
in daemon_cycle.py read daemon_cycle's bindings, so a test's patch there still reaches them.
"""

from __future__ import annotations

import json
import sys

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.cycle_records import ExitCode
from daemon_cycle_parts.discharge_match import (
    _build_row_status_text,
    _index_rows_by_agent,
    find_parked_proposals,
)

# Head of every guarded-reject rationale. classify_failure_rationale prefix-tests it and
# the monitor reject-bucket route stores it as a LIKE marker — compose tails onto it.
_PARKED_PATTERN_REASON = "covering pattern parked before apply"

# Actor token from the same closed set. The guard stamps WHO moved the row; the
# verdict instant stays unwritten, since nothing here adjudicated it.
_PARKED_PATTERN_ACTOR = "daemon-cycle-parked-guard"


def get_coverage_rows_by_agent() -> dict[str, list[dict]] | None:
    """Status-agnostic core.learning_log rows indexed by bare agent key.

    The intake index answers "which covered rows may still be discharged"; this
    one answers "which rows does the label cover at all", terminal rows included.
    Helper import absent or read failure → None, never an empty index, so an
    outage cannot read as "no stored row".
    """
    if not pg_access.HAS_PG_PATTERN_READ:
        return None
    rows = pg_access._pg_read_coverage_patterns()
    if rows is None:
        return None
    return _index_rows_by_agent(rows)


def update_parked_proposal_status(parked: list[dict]) -> list[int]:
    """Transition parked proposals still pending/snoozed → 'unadjudicated'; return those ids.

    Same shape as the same-agent supersede: status through the shared fragment +
    rationale + actor, one transaction. A row that left pending/snoozed since
    selection is left untouched.
    """
    if not parked:
        return []
    if not pg_access.HAS_PG_LOOP_WRITE:
        raise RuntimeError("proposal write helper unavailable (psycopg/helper import failed)")
    update_sql = (
        "UPDATE core.autoagent_proposals "
        f"SET status = {pg_access._PG_PROPOSAL_STATUS_SQL}, rationale = %s, reviewed_by = %s "
        "WHERE status IN ('pending', 'snoozed') AND id = %s "
        "RETURNING id"
    )
    rejected: list[int] = []
    with pg_access._pg_connect() as conn:
        with conn.cursor() as cur:
            for entry in parked:
                rows = _build_row_status_text(entry["rows"])
                rationale = f"{_PARKED_PATTERN_REASON} (rows {rows})"
                cur.execute(
                    update_sql,
                    ("unadjudicated", rationale, _PARKED_PATTERN_ACTOR, entry["proposal_id"]),
                )
                rejected.extend(row[0] for row in cur.fetchall())
        conn.commit()
    return rejected


def _emit_parked_pattern_guard(stdin_text: str, *, reject_parked: bool) -> int:
    """CLI arm: one JSON verdict line `{"guarded": [...], "rejected": [...]}` on stdout.

    stdin = the apply stage's PATCH_ROWS JSON lines (proposal_id, pattern_agent,
    pattern_label read; other keys ignored). Any failure → empty stdout + a named exit,
    and the stderr line names the interpreter, since one without psycopg fails every read.
    """
    try:
        triples = [json.loads(line) for line in stdin_text.splitlines() if line.strip()]
        coverage_by_agent = get_coverage_rows_by_agent()
        if coverage_by_agent is None:
            raise RuntimeError("status-agnostic pattern read failed or is unavailable")
        parked = find_parked_proposals(triples, coverage_by_agent)
        rejected = update_parked_proposal_status(parked) if reject_parked else []
    except Exception as exc:  # noqa: BLE001 — loud-fail: named exit code, nothing applies
        sys.stderr.write(
            f"[daemon-cycle] parked-pattern guard FAILED: {type(exc).__name__}: "
            f"{str(exc)[:200]} (interpreter={sys.executable} "
            f"python {sys.version.split()[0]}, pattern read import ok="
            f"{pg_access.HAS_PG_PATTERN_READ}) — nothing applies this run\n"
        )
        return ExitCode.PARKED_GUARD_FAILURE
    for entry in parked:
        rows = _build_row_status_text(entry["rows"])
        outcome = "rejected" if entry["proposal_id"] in rejected else "not applied"
        sys.stderr.write(
            f"[daemon-cycle] parked-pattern guard: proposal id={entry['proposal_id']} "
            f"covers only terminal row(s) [{rows}] — {outcome}\n"
        )
    sys.stdout.write(json.dumps({"guarded": parked, "rejected": rejected}) + "\n")
    return 0
