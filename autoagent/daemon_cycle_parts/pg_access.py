"""The guarded imports of the two PostgreSQL helper modules, in one place: hooks/_pg_learning_dualwrite.py
(pattern and outcome reads, pattern status writes) and scripts/_pg_dual_write_daemon.py (the
connection, loop-event, corpus-audit, spawn-manifest and trial-ledger writes), with the two
availability flags, the two captured import exceptions and the discharge vocabulary that exists on
both legs.

daemon_cycle.py reads every name here as an attribute of this module, at call time
(`pg_access._pg_connect()`, `pg_access.HAS_PG_LOOP_WRITE`), and re-exports none of them. So a
test patches `pg_access.X`, and that one patch reaches every reader; a part that takes over a PG
read or write reads the same binding the same way.

Stdlib only at this level; psycopg is reached through the two helpers alone, and a failed helper
import leaves that helper's names unbound here (flag False, exception captured). Nothing here reads
a daemon_cycle global or the environment. daemon_cycle.py imports this module after it has pinned
the hooks and scripts directories on sys.path, which is where the two helpers resolve from: an
import before those pins takes the degraded leg, and the module stays cached that way.
"""

from __future__ import annotations

import contextlib
import io
from typing import NamedTuple

# Every name daemon_cycle.py and the tests read here, bound or not on a given leg.
# Kept by hand: test_pg_access_names.py fails when it differs from what the guarded imports bind.
__all__ = [
    "DISCHARGE_APPLIED",
    "DISCHARGE_FAILED",
    "DISCHARGE_NOT_MATCHED",
    "HAS_PG_LOOP_WRITE",
    "HAS_PG_OUTCOME_READ",
    "HAS_PG_PATTERN_READ",
    "TRANSITION_FAILED",
    "TRIAL_LEDGER",
    "_PG_LOOP_IMPORT_EXC",
    "_PG_OUTCOME_IMPORT_EXC",
    "_PG_PROPOSAL_STATUS_SQL",
    "DischargeResult",
    "_pg_connect",
    "_pg_count_spawn_manifest",
    "_pg_discharge_learning_pattern",
    "_pg_is_negative_signal_outcome",
    "_pg_put_learning_pattern_status",
    "_pg_read_coverage_patterns",
    "_pg_read_outcomes_since",
    "_pg_read_pattern_evidence",
    "_pg_read_pattern_floors",
    "_pg_read_pending_patterns",
    "_pg_read_spawn_facts",
    "_pg_reject_learning_pattern",
    "_pg_write_corpus_audit",
    "_pg_write_loop_event",
    "_pg_write_spawn_manifest",
    "_pg_write_trial_ledger_row",
    "get_live_trial_key",
    "get_proposal_status_label_state",
]

# Optional-dependency import degradation is CAPTURED here, NOT written to stderr
# at import time: a bare CLI import of daemon_cycle (autoagent/lib/sensitive_patterns.py
# imports it purely to reach the compiled refusal patterns) MUST stay silent —
# the CliExitContract clean path asserts stderr == "". The PG helper
# itself writes a JSON `import_error` line to stderr AND re-raises on missing
# psycopg, so the redirect_stderr below swallows THAT import-time line too; it is
# scoped to this single import (stderr is restored on block exit — never globally
# silenced). The daemon re-surfaces the degradation LOUDLY at runtime instead
# (run_cycle() start + read_user_pending_patterns pattern-intake WARN), so a real
# daemon is never silently broken (shared-self-improve-hygiene Precondition Loud-Fail).
_PG_OUTCOME_IMPORT_EXC: Exception | None = None
try:
    with contextlib.redirect_stderr(io.StringIO()):
        from _pg_learning_dualwrite import (
            read_outcomes_since as _pg_read_outcomes_since,
            read_pending_learning_patterns as _pg_read_pending_patterns,
            read_coverage_learning_patterns as _pg_read_coverage_patterns,
            reject_learning_pattern as _pg_reject_learning_pattern,
            discharge_learning_pattern as _pg_discharge_learning_pattern,
            put_learning_pattern_status as _pg_put_learning_pattern_status,
            is_negative_signal_outcome as _pg_is_negative_signal_outcome,
            read_pattern_floors as _pg_read_pattern_floors,
            # the spawn read behind read_pattern_floors; the power check needs its rows
            _read_spawn_facts as _pg_read_spawn_facts,
            read_pattern_evidence as _pg_read_pattern_evidence,
            DischargeResult,
            DISCHARGE_APPLIED,
            DISCHARGE_NOT_MATCHED,
            DISCHARGE_FAILED,
            TRANSITION_FAILED,
        )
    HAS_PG_OUTCOME_READ = True
    HAS_PG_PATTERN_READ = True
except Exception as _pg_import_exc:  # noqa: BLE001 — psycopg or helper itself
    HAS_PG_OUTCOME_READ = False
    HAS_PG_PATTERN_READ = False
    _PG_OUTCOME_IMPORT_EXC = _pg_import_exc

    # Discharge vocabulary must exist even on the degraded path — the stage
    # below names these outcomes in its report, and a NameError there would
    # convert a driver-absent environment into a crash.
    class DischargeResult(NamedTuple):  # type: ignore[no-redef]
        outcome: str
        row_id: int | None

    DISCHARGE_APPLIED = "applied"
    DISCHARGE_NOT_MATCHED = "not_matched"
    DISCHARGE_FAILED = "failed"
    TRANSITION_FAILED = "failed"

    def _pg_discharge_learning_pattern(pattern_id: int, reason: str) -> DischargeResult:
        return DischargeResult(DISCHARGE_FAILED, None)

# Same optional-dependency policy as the _pg_learning_dualwrite peer above: this
# helper ALSO writes a JSON `import_error` line to stderr and re-raises on missing
# psycopg, so redirect_stderr swallows that import-time line (scoped to this one
# import — stderr restored on block exit, never globally silenced). Stay SILENT at
# import time (CLI clean-path contract); surface the degradation LOUDLY at daemon
# runtime — run_cycle() start plus the emit_loop_events path=subprocess marker
# (Precondition Loud-Fail).
_PG_LOOP_IMPORT_EXC: Exception | None = None
try:
    with contextlib.redirect_stderr(io.StringIO()):
        from _pg_dual_write_daemon import (
            _connect as _pg_connect,
            PROPOSAL_STATUS_SQL as _PG_PROPOSAL_STATUS_SQL,
            write_autoagent_loop_event as _pg_write_loop_event,
            write_autoagent_corpus_audit as _pg_write_corpus_audit,
            get_proposal_status_label_state,
            write_spawn_manifest_rows as _pg_write_spawn_manifest,
            get_spawn_manifest_row_count as _pg_count_spawn_manifest,
            TRIAL_LEDGER,
            write_trial_ledger_row as _pg_write_trial_ledger_row,
            get_live_trial_key,
        )
    HAS_PG_LOOP_WRITE = True
except Exception as _pg_loop_import_exc:  # noqa: BLE001 — psycopg or helper itself
    HAS_PG_LOOP_WRITE = False
    _PG_LOOP_IMPORT_EXC = _pg_loop_import_exc
