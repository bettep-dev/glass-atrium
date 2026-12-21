"""The applied-proposal discharge: the untruncated intake rows indexed by agent, the stage that
moves the pattern row each applied proposal links to into its terminal status, and the reporting
of a link the intake read dropped (a stranded, non-terminal row is loud).

daemon_cycle.py imports the names it calls from here. The PG names are read
through `pg_access`, the status-agnostic coverage read through `parked_guard` and the loop-event
helper call through `loop_emit` (inside gate_events.py), each by attribute at call time: a test
replaces any of them on that module. Nothing here reads a daemon_cycle global. daemon_cycle.py
imports this module after pg_access.
"""

from __future__ import annotations

import sys
from datetime import datetime, timezone

from daemon_cycle_parts import parked_guard, pg_access
from daemon_cycle_parts.discharge_match import (
    DISCHARGE_EVENT_INTAKE_MISS,
    PATTERN_TERMINAL_STATUSES,
    DischargeReport,
    _index_rows_by_agent,
)
from daemon_cycle_parts.gate_events import _emit_gate_loop_event


def get_pattern_rows_by_agent() -> dict[str, list[dict]] | None:
    """Untruncated core.learning_log intake rows indexed by bare agent key.

    Read ONCE per cycle and shared across every proposal in the window: several
    proposals commonly target the same agent, and a per-proposal read multiplies
    the query for no new information.

    Deliberately NOT read_user_pending_patterns' result — that list is
    roster-filtered (cross-cutting and roster-mismatch rows skipped) and
    agent-capped downstream, so a linked row outside it would never discharge,
    its frequency would keep growing, and it would re-fire.

    Helper import absent → None, reported by the caller as an OUTAGE. A read
    ERROR degrades upstream to [] (the intake module's own fail-open), so the
    applied-proposal read — which does return None — is the outage canary.
    """
    if not pg_access.HAS_PG_PATTERN_READ:
        return None
    # The helper answers a list on every path; a None from a stand-in is still read as an outage.
    rows: list[dict] | None = pg_access._pg_read_pending_patterns()
    if rows is None:
        return None
    return _index_rows_by_agent(rows)


def discharge_applied_patterns(
    applied_rows: list[tuple] | None,
    rows_by_agent: dict[str, list[dict]] | None,
    *,
    live: bool,
) -> DischargeReport:
    """Discharge the pattern row each proposal applied this window links to.

    An applied patch leaves the core.learning_log row it was generated from
    'identified', so without this stage its frequency keeps growing and the same
    prose rule re-fires stricter every cycle.

    Only a linked row still in the intake index transitions: an unlinked proposal
    or a row the intake read dropped (terminal, dormant, outside the intake tiers)
    is counted and skipped, never resolved another way — a dropped row that is not
    terminal is also WARNed (_report_outside_intake). An unreadable input is an
    outage, so the stage can never fall back to an agent's whole row set.

    live: False in a no-write cycle — the rows that would transition are logged.
    """
    if applied_rows is None or rows_by_agent is None:
        sys.stderr.write(
            "[daemon-cycle] WARN: discharge SKIPPED this cycle — read outage "
            "(applied-proposal or pattern read unavailable); this is NOT "
            "'nothing to discharge', and no row was transitioned\n"
        )
        return DischargeReport(True, [], [], [], [], [])

    intake_ids = {row["id"] for rows in rows_by_agent.values() for row in rows}
    report = DischargeReport(False, [], [], [], [], [])
    outside_links: list[tuple[int, int]] = []
    for proposal_id, pattern_id in applied_rows:
        if pattern_id is None:
            report.unlinked.append(proposal_id)
        elif pattern_id not in intake_ids:
            report.outside_intake.append(proposal_id)
            outside_links.append((proposal_id, pattern_id))
        elif not live:
            report.would_discharge.append(pattern_id)
        else:
            _discharge_linked_row(proposal_id, pattern_id, report)
    _report_outside_intake(outside_links, live=live)

    skipped_summary = (
        f"{len(report.unlinked)} unlinked proposal(s) skipped, "
        f"{len(report.outside_intake)} linked to a row outside intake "
        f"{sorted(report.outside_intake)}"
    )
    if live:
        sys.stderr.write(
            f"[daemon-cycle] discharge: {len(report.discharged)} row(s) transitioned "
            f"{sorted(report.discharged)}, {len(report.failed)} failed "
            f"{sorted(report.failed)}; {skipped_summary}\n"
        )
    else:
        sys.stderr.write(
            f"[daemon-cycle] discharge (dry-run, no-write cycle): would-discharge "
            f"{len(report.would_discharge)} row(s) {sorted(report.would_discharge)}; "
            f"{skipped_summary}\n"
        )
    return report


def _discharge_linked_row(proposal_id: int, pattern_id: int, report: DischargeReport) -> None:
    """One transition; a not-matched answer (row went terminal since the read) lands nowhere."""
    result = pg_access._pg_discharge_learning_pattern(
        pattern_id, f"discharged by applied proposal id={proposal_id}"
    )
    if result.outcome == pg_access.DISCHARGE_APPLIED:
        report.discharged.append(pattern_id)
    elif result.outcome == pg_access.DISCHARGE_FAILED:
        report.failed.append(pattern_id)
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge transition failed — "
            f"learning_log id={pattern_id} (proposal id={proposal_id}); the "
            "call never completed, retried next cycle\n"
        )


def _report_outside_intake(links: list[tuple[int, int]], *, live: bool) -> None:
    """Classify each (proposal id, row id) link the intake read dropped.

    A terminal row is the benign window overlap, left to the summary count. A
    non-terminal one is stranded once the window passes and re-fires back in
    intake, so it is loud (Precondition Loud-Fail's third leg). The status-agnostic
    read runs only when such a link exists.
    """
    if not links:
        return
    coverage_by_agent = parked_guard.get_coverage_rows_by_agent()
    if coverage_by_agent is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge — status-agnostic read outage; "
            f"{len(links)} link(s) outside intake unclassified (proposals "
            f"{sorted(proposal_id for proposal_id, _ in links)}), a stranded row "
            "is NOT ruled out\n"
        )
        return
    rows_by_id = {row["id"]: row for rows in coverage_by_agent.values() for row in rows}
    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    for proposal_id, pattern_id in links:
        _warn_stranded_link(
            proposal_id, pattern_id, rows_by_id.get(pattern_id), event_ts, live=live
        )


def _warn_stranded_link(
    proposal_id: int, pattern_id: int, row: dict | None, event_ts: str, *, live: bool
) -> None:
    """WARN for an absent or non-terminal linked row; the verdict event only in a writing cycle."""
    if row is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge — applied proposal id={proposal_id} links "
            f"learning_log id={pattern_id}, absent from the status-agnostic read\n"
        )
        return
    if row.get("status") in PATTERN_TERMINAL_STATUSES:
        return
    agent = row.get("agent") or ""
    sys.stderr.write(
        f"[daemon-cycle] WARN: pattern {DISCHARGE_EVENT_INTAKE_MISS} — agent={agent} "
        f"({(row.get('pattern_signature') or '')[:80]!r}): applied proposal "
        f"id={proposal_id} links non-terminal row {pattern_id} ({row.get('status')}) "
        "absent from the intake read — not discharged, stranded once the window passes\n"
    )
    if live:
        # Namespaced — a learning_log row id and a proposal id collide as bare integers.
        _emit_gate_loop_event(
            agent,
            event_ts,
            DISCHARGE_EVENT_INTAKE_MISS,
            event_subject=f"proposal:{proposal_id}",
        )
