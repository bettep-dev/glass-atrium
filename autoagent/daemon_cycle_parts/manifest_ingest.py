"""The manifest ingest under its lock: the walk of the manifest spools into stored rows, the close
of a spool that is read to its end, the binding of unstored deliveries to the open A/A or to a
trial, and the read of the state a binding needs.

daemon_cycle.py imports the names it calls from here. The loop-event helper
is read through `loop_emit`, and the manifest write through `pg_access`, by attribute at call
time, so a test's patch of `daemon_cycle.loop_emit.X` or `daemon_cycle.pg_access.X` reaches this
part; the open A/A comes from aa_state.py, which reads the latest start on `aa_ledger`. The
functions here call each other by this module's bindings.
Nothing here reads a daemon_cycle global. daemon_cycle.py imports this module after pg_access,
for the reason pg_access.py gives. Taking the lock, and the command that calls the ingest, stay
in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from pathlib import Path

from daemon_cycle_parts import loop_emit, pg_access
from daemon_cycle_parts.aa_records import AaStateUnreadable
from daemon_cycle_parts.aa_state import _read_open_aa_start
from daemon_cycle_parts.canary_files import CANARY
from daemon_cycle_parts.manifest_binding import (
    _bind_to_open_aa,
    _bind_unjudged,
    _get_unstored_deliveries,
    _read_trial_bindings,
)
from daemon_cycle_parts.manifest_lines import (
    MANIFEST_SPOOL_CLOSED_EVAL_RESULT,
    _find_manifest_spools,
    _get_lines_without_row,
    _get_manifest_rows,
    _get_row_trial,
    _is_trial_hash,
)
from daemon_cycle_parts.manifest_records import (
    DeliveryBinding,
    ManifestIngest,
    ManifestRow,
    ManifestSpoolClose,
    UnjudgedRows,
)
from daemon_cycle_parts.roster_intake import _agent_roster
from daemon_cycle_parts.stage_log import _describe_fault, _log_trial_filing, _warn_unbound


def _ingest_manifest_under_lock(
    live_log: Path,
    new_spool: Path,
    *,
    is_name_free: bool,
    event_ts: str,
    binding: DeliveryBinding,
) -> ManifestIngest:
    ingest = ManifestIngest(status="ok")
    for spool in _find_manifest_spools(live_log):
        try:
            ingest.closed.append(_close_manifest_spool(spool, event_ts=event_ts, binding=binding))
        except Exception as exc:  # noqa: BLE001 — PG or filesystem fault; named WARN below
            ingest.status = f"skipped:spool {spool.name} kept"
            sys.stderr.write(
                f"[daemon-cycle] WARN: manifest ingest: spool {spool.name} kept, live log "
                f"not rotated — {_describe_fault(exc)}\n"
            )
            return ingest
    try:
        if not live_log.is_file() or live_log.stat().st_size == 0:
            return ingest
        if not is_name_free:
            ingest.status = f"skipped:spool name {new_spool.name} already ingested"
            sys.stderr.write(
                f"[daemon-cycle] WARN: manifest ingest: {new_spool.name} already holds "
                "rows — live log not rotated this cycle\n"
            )
            return ingest
        live_log.rename(new_spool)
    except OSError as exc:  # e.g. the hook backstop removed the live log
        ingest.status = f"skipped:rotation of {live_log.name} failed"
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest ingest: live log {live_log.name} not "
            f"rotated — stat or rename failed: {type(exc).__name__}: {exc}\n"
        )
        return ingest
    ingest.rotated_to = new_spool.name
    try:
        rows, _ = _get_manifest_rows(new_spool.read_bytes(), is_final=False)
        pg_access._pg_write_spawn_manifest(new_spool.name, rows)
    except Exception as exc:  # noqa: BLE001 — the next cycle's re-read retries it; named WARN
        ingest.status = f"skipped:spool {new_spool.name} kept"
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest ingest: spool {new_spool.name} kept for the next "
            f"cycle's re-read — {_describe_fault(exc)}\n"
        )
    else:
        # is_name_free proved the spool held no row → every row read here is new
        bind_manifest_deliveries(new_spool.name, rows, binding)
    return ingest


def _close_manifest_spool(
    spool: Path, *, event_ts: str, binding: DeliveryBinding
) -> ManifestSpoolClose:
    """Final re-read → commit → binding of the rows it added → the lines-read vs rows-present
    record → unlink. Raises when that record is not stored: the spool stays for the next cycle."""
    rows, lines_read = _get_manifest_rows(spool.read_bytes(), is_final=True)
    unstored = _get_unstored_deliveries(spool.name, rows)
    rows_present = pg_access._pg_write_spawn_manifest(spool.name, rows)
    bind_manifest_deliveries(spool.name, unstored, binding)
    close = ManifestSpoolClose(spool=spool.name, lines_read=lines_read, rows_present=rows_present)
    _write_spool_close(close, event_ts=event_ts)
    spool.unlink()
    lines_without_row = _get_lines_without_row(close)
    if lines_without_row:
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest spool {spool.name} closed with "
            f"{lines_without_row} line(s) without a row (unparseable)\n"
        )
    return close


def _write_spool_close(close: ManifestSpoolClose, *, event_ts: str) -> None:
    is_stored = loop_emit._invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": "daemon-cycle",
                "eval_result": MANIFEST_SPOOL_CLOSED_EVAL_RESULT,
                # Read as rule-line changes by the monitor → spool counts stay off.
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": close.spool,
                "lines_read": close.lines_read,
                "lines_without_row": _get_lines_without_row(close),
            },
        }
    )
    if not is_stored:
        raise RuntimeError("its close row was not stored")


def bind_manifest_deliveries(
    spool: str, rows: list[ManifestRow], binding: DeliveryBinding
) -> None:
    """Bind each delivered row to a trial (plan → Read-side binding); never raises.

    - A row of an agent with an open live trial, started at or after its pre-registration's
      commit: the trial's canary hash binds — filed at the start when started at or after the
      start record's second, else in no arm; a racing row is neither bound nor foreign; any
      other hash voids the trial through its <live trial key>:decision row and the file is
      removed — once per trial and ingest; a void the ledger does not take is not held: that
      cycle's trial stage reads the stored row again (run_trial_stage).
    - Any other roster row started in the open A/A's window binds to it: a delivered hash other
      than the A/A text's voids the A/A, whatever salt the row carries.
    - Any other row is a delivery with no open trial: its unbound row, a named WARN, and its
      agent's canary file removed unless the agent has an open trial — no racing row gets any.
    - A racing row: its salt names an aa-start or aa-restart row and its hash is the A/A text's,
      or its salt names a decided live pre-registration of its own agent and its hash is that
      pre-registration's canary hash.
    - The open state unreadable → no row bound, a named WARN with the count; on the A/A leg and
      the no-trial branch those rows are never bound later — an open live trial's are judged
      from the store at that cycle's trial stage (run_trial_stage).
    - The salt rows unreadable → the rows the racing predicate judges (a trial row of another
      hash, a row bound to no open trial or A/A) stay unbound, a named WARN with the count: no
      trial voided, no file removed; trial-hash and A/A rows still bind. A row bound to no open
      trial or A/A is never bound later; a trial row of another hash is judged from the store
      at that cycle's trial stage.
    """
    delivered = [row for row in rows if row.delivered]
    if not delivered:
        return
    _read_binding_state(binding)
    if binding.fault is not None:
        _warn_unbound(spool, len(delivered), binding.fault)
        return
    in_trial = [row for row in delivered if _get_row_trial(row, binding) is not None]
    trial_offsets = {row.line_offset for row in in_trial}
    outside = [
        row
        for row in delivered
        if row.line_offset not in trial_offsets and not _bind_to_open_aa(row, binding)
    ]
    foreign = [row for row in in_trial if not _is_trial_hash(row, binding)]
    _log_trial_filing(spool, [row for row in in_trial if row not in foreign], binding)
    _bind_unjudged(spool, UnjudgedRows(foreign, outside), binding)


def _read_binding_state(binding: DeliveryBinding) -> None:
    if binding.is_read:
        return
    binding.is_read = True
    binding.roster = frozenset(
        CANARY.UNSAFE_KEY.sub("", agent) for agent in _agent_roster(binding.agents_dir)
    )
    try:
        binding.latest = _read_open_aa_start()
    except AaStateUnreadable as exc:
        binding.fault = f"open A/A state unreadable: {exc}"
        return
    try:
        binding.trials = _read_trial_bindings()
    except Exception as exc:  # noqa: BLE001 — any read fault leaves the rows unbound, named
        binding.fault = f"open trial state unreadable: {_describe_fault(exc)}"
