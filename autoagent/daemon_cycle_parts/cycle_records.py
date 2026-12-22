"""The records the cycle's own steps hand around: the spend ledger of one cycle with its
unlimited-agents sentinel and ceiling parse, and the result records of the floor
terminalization, the single-proposal regen, the timeout back-off, the regression gate, the
confound watch and graduation, the cycle report written to daemon-reports/, and the exit codes
`_main` returns. Shapes and the ledger's own arithmetic only: the steps that fill them stay in
daemon_cycle.py.

daemon_cycle.py re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from enum import IntEnum
from typing import Literal, NamedTuple

from daemon_cycle_parts.manifest_records import ManifestIngest
from daemon_cycle_parts.models import PatchResult
from daemon_cycle_parts.power_contract import _get_power_counts


# Per-cycle agent cap sentinel — an explicit 0/negative limit, or a configured "0",
# → unlimited (ALL agents). Positive int → cap.
UNLIMITED_AGENTS = 1_000_000


@dataclass
class CycleSpendLedger:
    """Worst-case spend of one cycle's worker and pre-verify calls.

    The CLI runs with --output-format text, so the loop never learns a call's real
    cost. Each call is charged at its own --max-budget-usd cap instead: the most it
    may spend. ``charged`` therefore never undercounts, and a cycle that stops at
    the ceiling has spent at most that much (plus the retries of the agent it was
    on, see _run_generation_loop).

    ceiling None = no ceiling (daemon-config.json cycle_max_budget_usd unset).

    The ledger also counts the agents the cycle started a generator call for, against
    ``max_agents`` (_resolve_agent_limit; UNLIMITED_AGENTS = no cap), and names the
    agents that cap left for the next cycle.
    """

    ceiling: Decimal | None
    charged: Decimal = Decimal("0.00")
    calls: int = 0
    max_agents: int = UNLIMITED_AGENTS
    agents_started: int = 0
    agents_held: list[str] = field(default_factory=list)

    def charge(self, per_call_cap: str) -> None:
        self.charged += Decimal(per_call_cap)
        self.calls += 1

    def has_room_for(self, amount: Decimal) -> bool:
        return self.ceiling is None or self.charged + amount <= self.ceiling

    def has_agent_slot(self) -> bool:
        return self.agents_started < self.max_agents


def _parse_cycle_ceiling(value: str) -> Decimal | None:
    """daemon-config.json cycle_max_budget_usd → Decimal; "" → None (no ceiling).

    The loader already validated the shape (a malformed value arrives as "0.00").
    """
    return Decimal(value) if value else None


@dataclass(frozen=True)
class FloorTerminalization:
    """Resolved status of a candidate at the floor.

    `terminalized` is True only for an unbound auto+pending candidate — in that case the
    routing fields carry the rewritten terminal-reject values; otherwise they echo
    the inputs unchanged. `promotion_tier` always echoes its input (a label).
    """

    classification: str
    approval_tier: str
    status_value: str
    rationale: str
    terminalized: bool
    promotion_tier: str


@dataclass(frozen=True)
class SingleRegenResult:
    """Single-proposal regen+validate result (source-of-truth for the stdout JSON)."""

    proposal_id: int
    action: Literal["regenerated", "already_applied", "unrecoverable", "invalid", "in_trial"]
    preverify_passed: bool | None
    preverify_axes: dict[str, bool] | None
    reason: str
    # Diff to UPDATE (filled only when regenerated + not dry_run — internal use).
    new_diff: str = ""

    def to_payload(self) -> dict[str, object]:
        """Machine payload for the orchestrator (daemon-apply.sh). Excludes new_diff."""
        return {
            "proposal_id": self.proposal_id,
            "action": self.action,
            "preverify_passed": self.preverify_passed,
            "preverify_axes": self.preverify_axes,
            "reason": self.reason,
        }


class BackoffState(NamedTuple):
    """One target's back-off standing — a held hold is never a silent one."""

    streak: int  # consecutive timeouts recorded under the CURRENT ceiling
    held_cycles: int  # consecutive back-off skip cycles at the head
    superseded_skipped: int  # timeouts looked past as measured under another ceiling
    probe_due: bool


class RegressionGateReport(NamedTuple):
    """Gate verdict for one cycle — an indeterminate read is never an empty set."""

    indeterminate: bool
    blocked_rows: frozenset[int]
    entries: tuple[tuple[str, int, int], ...]  # (agent, row_id, warning_age_days)


class ConfoundSignature(NamedTuple):
    """One agent's "patches landed, overage rate did not move" observation."""

    agent: str
    event_ts: datetime  # the agent's latest apply in the window — the dedup key
    applied_count: int
    pre_rate: float  # overage crossings per day before that apply
    post_rate: float  # overage crossings per day after it


class GraduationEvidence(NamedTuple):
    """One won proposal's rows as graduation reads them."""

    proposal_id: int
    trial_key: str
    agent: str  # the pre-registration row's
    preregistration: object  # its payload
    decision: object  # the decision row's payload
    target_file: str | None  # the proposal row's
    proposed_diff: str | None  # the proposal row's


class GraduationExpectation(NamedTuple):
    """What the apply must find: the diff the pre-registration sealed and its canary text hash."""

    diff_sha256: str
    text_sha256: str


class ExitCode(IntEnum):
    """Named non-zero `_main` exit codes, one per loud-fail its caller tells apart."""

    # systemic zero-output regression — the launchd wrapper never sees a clean 0
    CYCLE_REGRESSION = 6
    # PG fault in the auth-mislabel backfill — distinct from a generation regression
    BACKFILL_PG = 7
    # parked-pattern guard failed (read, input or write) — empty stdout, nothing applies
    PARKED_GUARD_FAILURE = 8
    # rejected daemon-config.json tier knob or budget, or an unusable file — the cycle
    # would otherwise run on defaults the operator did not choose
    DAEMON_CONFIG_INVALID = 9
    # unadjudicated backfill deferred: sandbox DB, unreadable ps listing, live cycle, label absent
    BACKFILL_DEFERRED = 10
    # unadjudicated backfill caller holds no .apply-lock in the mode's ancestor chain
    BACKFILL_LOCK_NOT_HELD = 11
    # credential outage (cost guard 'infra_fault') — wins over CYCLE_REGRESSION, its consequence
    AUTH_OUTAGE = 12
    # unadjudicated backfill committed but its completion record or marker removal failed
    BACKFILL_RECORD_FAILED = 13
    # --aa-start refused, nothing written — the stderr line names the AA.REFUSAL cause
    AA_START_REFUSED = 14
    # writing cycle refused before any stage — the code tree is not its install
    CYCLE_INSTALL_REFUSED = 15
    # --aa-invalidate refused, nothing written — the stderr line names the AA.REFUSAL cause
    AA_INVALIDATION_REFUSED = 16
    # --aa-invalidate on the open start without --confirm-open-aa, nothing written — irreversible
    AA_INVALIDATION_UNCONFIRMED = 17
    # --approve-trial refused, nothing written — the stderr line names why
    TRIAL_APPROVAL_REFUSED = 18


@dataclass
class CycleReport:
    """Top-level JSON shape written to daemon-reports/."""

    cycle_date: str           # YYYY-MM-DD (UTC)
    generated_at: str         # ISO8601 UTC ms
    patterns_processed: int
    cost_guard: dict[str, str | int]
    patches: list[PatchResult] = field(default_factory=list)
    # 'ok' (default) or 'regression' — set in run_cycle when a systemic
    # zero-output regression is detected (this cycle ingested input and rejected
    # all of it, plus a corroborating crit). _main reads this and exits non-clean
    # so an unattended launchd run STOPS reporting a clean exit 0. A quiet night
    # (patches=[]) leaves this 'ok'.
    cycle_status: str = "ok"
    # None = the ingest did not run (no-write mode).
    manifest_ingest: ManifestIngest | None = None
    # check_pattern_power's verdict → count; every verdict present, zero included.
    power_check: dict[str, int] = field(default_factory=lambda: _get_power_counts())
    # aa_progress.py → AaProgress as a dict, read after the A/A stage; None = not read (no-write
    # mode). An all-zero report under an open, closed or failed A/A is told apart here.
    aa_state: dict[str, object] | None = None
