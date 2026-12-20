"""The cost guard's reading of a finished cycle and the two alerts it raises: the state derived
from the patches' failure classes (infra_fault, warn or ok), the credential-outage CRIT with its
loop event, and the spend-cap WARN.

daemon_cycle.py imports the names it calls from here. The loop-event helper
call is read through `loop_emit` by attribute at call time, so a test's patch of
`loop_emit._invoke_pg_helper` reaches the outage alert. Nothing here reads a daemon_cycle global:
a test's patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
daemon_cycle.py imports this module after pg_access, which loop_emit reads.
"""

from __future__ import annotations

import sys

from daemon_cycle_parts import loop_emit
from daemon_cycle_parts.cycle_records import CycleReport, ExitCode
from daemon_cycle_parts.failure_classes import (
    FAILURE_CLASS_AUTH,
    FAILURE_CLASS_BUDGET,
    FAILURE_CLASS_QUOTA,
)
from daemon_cycle_parts.park_reasons import AUTH_OUTAGE_EVAL_RESULT
from daemon_cycle_parts.stage_log import _describe_fault


def derive_cost_guard_state(report: CycleReport) -> str:
    """Derive the cost-guard state enum from the cycle's per-patch failure classes.

    The cost_guard dict carries POLICY params (caps/budgets), not a state enum —
    so the state is computed at cycle end from the aggregate failure_class set:
      - any auth-failure → 'infra_fault'  (a 401/credential outage, NOT spend —
        the monitor chip must show "Auth fault", never a "Spending guard" warning);
      - a genuine quota/budget cap → 'warn' (real spend signal);
      - otherwise → 'ok' (clean / quality-only / quiet night).
    Precedence: infra_fault > warn > ok — a credential outage is the most
    actionable signal and MUST NOT be masked by a co-occurring quota row.

    _pg_push_autoagent_cycle.py reads cost_guard['state'] as the explicit_state
    override (its accepted set includes 'infra_fault').
    """
    classes = {(p.failure_class or "") for p in report.patches}
    if FAILURE_CLASS_AUTH in classes:
        return "infra_fault"
    if FAILURE_CLASS_QUOTA in classes or FAILURE_CLASS_BUDGET in classes:
        return "warn"
    return "ok"


def alert_auth_outage(report: CycleReport, *, skip_loop_emit: bool) -> None:
    """Credential-outage CRIT — stderr line, plus one loop event unless skip_loop_emit.

    Precondition Loud-Fail's second and third legs beside ExitCode.AUTH_OUTAGE;
    the event is census class, one row per (cycle instant, daemon-cycle, cause).
    """
    sys.stderr.write(
        "[daemon-cycle] CRIT: auth outage — cost guard 'infra_fault': a credential "
        "failure (401) stopped this cycle's generation; re-authenticate the claude "
        f"CLI; exit {int(ExitCode.AUTH_OUTAGE)}\n"
    )
    if skip_loop_emit:
        return
    try:
        loop_emit._invoke_pg_helper(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    "event_ts": report.generated_at,
                    "agent": "daemon-cycle",
                    "eval_result": AUTH_OUTAGE_EVAL_RESULT,
                    "changes_added": 0,
                    "changes_removed": 0,
                    "rice": None,
                    "subject": None,
                },
            }
        )
    except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip; the exit code still reports it
        sys.stderr.write(
            f"[daemon-cycle] WARN: auth-outage loop event lost: {_describe_fault(exc)}\n"
        )


def alert_spend_cap(report: CycleReport) -> None:
    """Spend-cap WARN — one stderr line per cap class (cost guard 'warn') among the patches.

    Exit stays 0: a cap is a real spend signal, not a defect; printed beside an auth-outage CRIT too.
    """
    for failure_class in (FAILURE_CLASS_QUOTA, FAILURE_CLASS_BUDGET):
        count = sum(1 for p in report.patches if p.failure_class == failure_class)
        if count:
            noun = "patch" if count == 1 else "patches"
            sys.stderr.write(
                f"[daemon-cycle] WARN: spend cap — {failure_class} on {count} {noun}; "
                "those patterns generated nothing this cycle\n"
            )
