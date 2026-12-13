"""The record types the trial machinery passes around: power and design-effect readings, arm
counts, looks and their accrual, guardrail and harm baselines, and the per-trial rows the stage
judgment reads. Shapes only: no PG access and no arithmetic lives here.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from pathlib import Path
from typing import NamedTuple

from daemon_cycle_parts.models import Pattern


class PowerUnits(NamedTuple):
    projected: float
    # None = no finite trial size, or the design effect is unmeasured
    required: float | None


class PowerCheck(NamedTuple):
    verdict: str
    units: PowerUnits
    design_effect: float | None  # design effect the units were sized at; None = unmeasured


class GuardrailDesignEffects(NamedTuple):
    """The agent's guardrail rows from passed A/As; None = no row."""

    no_stop: float | None  # the leg's own row: sizes its harm check
    proxy: float | None  # the union-event emit_failure row: stated only, sizes and stops nothing


class ArmCount(NamedTuple):
    events: int
    units: int


class TrialArms(NamedTuple):
    control: ArmCount
    treatment: ArmCount


class ShadowRow(NamedTuple):
    event: str
    actor: str
    payload: dict
    dedupe_key: str


class Look(NamedTuple):
    number: int  # 1-based, in pre-registration order
    registration: Mapping[str, float]  # the pre-registered fraction, milestone and boundary


class LookAccrual(NamedTuple):
    tasks: int
    arms: TrialArms | None = None
    z: float | None = None  # the primary's reduction over its independent-spawn standard error


class StartedTrial(NamedTuple):
    """A judged, started live trial as its looks read it."""

    canary: TrialCanary  # its pre-registration row: identity, payload and the arm salt
    started_at: datetime  # the start record's instant


class LookReadings(NamedTuple):
    """One cycle's readings of a trial, as each reached look's row carries them."""

    accrual: LookAccrual
    rises: Mapping[str, float | None]  # per harm check; None = undefined on this cycle's data
    redelegation: dict | None  # the cycle's count; None = every reached look already recorded


class PreregistrationInputs(NamedTuple):
    """A bound candidate's inputs beside its power pass."""

    detection_start: datetime
    canary_text: str
    redelegation: dict  # the window row, get_redelegation_row


class FollowUpBaseline(NamedTuple):
    """The count's statistics: follow-ups per counted spawn; None = no reading."""

    n: int  # counted spawns
    mean: float | None
    sd: float | None  # None under two counted spawns


class GuardrailBaseline(NamedTuple):
    """An agent's own baseline readings its guardrail harm checks are stated on; None = no reading."""

    no_stop_rate: float | None  # spawns ending without a SubagentStop
    verified_fail_rate: float | None  # over graded rows; None = no row graded
    tool_use: ToolUseBaseline


class ToolUseBaseline(NamedTuple):
    """Recorded tool uses per spawn; None = no reading."""

    mean: float | None
    sd: float | None  # None under two recorded readings


class HarmSizing(NamedTuple):
    """What a trial's harm checks are sized on: the primary's rate, the per-arm sample, k and the
    guardrail design effects the no-SubagentStop leg and its proxy line are stated at."""

    primary_rate: float | None
    per_arm: int | None
    guardrail_count: int
    design_effects: GuardrailDesignEffects = GuardrailDesignEffects(None, None)


class HarmStage(NamedTuple):
    """One check's per-stage inputs: the per-arm sample both stages size on, each stage's α, and
    the design effect it is stated at — None states it at the unmeasured bracket."""

    per_arm: int | None
    alpha: StageAlpha
    design_effect: float | None = None


class StageAlpha(NamedTuple):
    trial: float
    watch: float  # a guardrail's family share 0.05/k; the primary's own trial α


class TrialCanary(NamedTuple):
    """An open live trial's canary source: its committed pre-registration row."""

    salt_id: int  # the pre-registration row's id
    agent: str
    key: str  # the live trial key
    pattern_id: int | None
    payload: dict
    recorded_at: datetime
    is_started: bool  # its <live trial key>:start row landed


class OpenTrials(NamedTuple):
    current: list[TrialCanary]
    invalidated: list[TrialCanary]  # sized on an A/A start invalidated since → voided, unjudged


class StageJudgment(NamedTuple):
    """One trial stage's verdict on its open trials' stored rows, by trial key."""

    voided: frozenset[str]  # a foreign row's void written or refused → out of this stage
    unjudged: frozenset[str]  # a read fault left its rows unjudged → no canary written or renewed


class PriorAttempt(NamedTuple):
    proposal_id: int
    label: str
    status: str
    diff: str
    look: dict | None  # the trial's latest live look payload
    decision: dict | None  # its live decision payload


class TrialCandidate(NamedTuple):
    """A routed candidate's inputs to its live pre-registration."""

    lead_pattern: Pattern
    route: tuple[str, str]  # (approval tier, status)
    diff: str
    target: Path  # the agent body the apply lands the diff on
