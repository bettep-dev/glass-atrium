"""The record types that carry the outcome-signal shapes of hooks/_outcome_signal.py: the power
check's inputs, subjects and passes, the re-delegation count's inputs, the roster's spawns, the
A/A evidence, and a spawn with its arm. Shapes only: no PG access and no arithmetic lives here.

Split out of daemon_cycle.py, which re-exports every name here. Unlike the other parts, this one
imports from hooks/: `_outcome_signal` is stdlib-only by contract, and daemon_cycle.py puts the
hooks directory on sys.path before it imports any part, so this imports on an install's python3
3.9 the same way. Imported by itself, it needs the hooks directory on sys.path. Nothing here reads
a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that stays in
daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime
from types import MappingProxyType
from typing import NamedTuple

from _outcome_signal import FloorResult, PairWindows, SpawnFacts, WindowCount

from daemon_cycle_parts.aa_records import AaWindow
from daemon_cycle_parts.models import Pattern
from daemon_cycle_parts.trial_records import GuardrailDesignEffects, PowerCheck


class PowerPass(NamedTuple):
    """One power-passing pattern with the evidence a bound candidate's live trial is sized on."""

    pattern: Pattern
    baseline: WindowCount
    design_effect: float
    required: float  # both arms' units at design_effect
    spawns: list[SpawnFacts]
    provenance_start: datetime | None  # the floor's; None covers nothing
    aa_start_id: int | None  # the A/A start design_effect came from
    guardrail_design_effects: GuardrailDesignEffects = GuardrailDesignEffects(None, None)


class PowerResult(NamedTuple):
    counts: dict[str, int]  # verdict → count, every verdict present
    passes: list[PowerPass]
    windows: PairWindows | None  # None = no keyed pattern, nothing judged


class PowerInputs(NamedTuple):
    provenance_start: datetime | None
    spawns: dict[str, list[SpawnFacts]]
    # (agent, metric key) → its latest passed A/A design effect; an absent pair is unmeasured
    design_effects: dict[tuple[str, str], float]
    # design effect unusable: every pair on a ledger fault, one pair on an invalid stored row
    unchecked_keys: frozenset[tuple[str, str]]
    # (agent, metric key) → the A/A start its design effect came from
    aa_start_ids: dict[tuple[str, str], int]
    # agent → its union-event row's design effect; never read by the power check
    proxy_design_effects: Mapping[str, float] = MappingProxyType({})


class PowerSubject(NamedTuple):
    key: tuple[str, str]  # (agent, metric key) in the power inputs
    floor: FloorResult


class CheckedSubject(NamedTuple):
    subject: PowerSubject
    check: PowerCheck


class CountInputs(NamedTuple):
    """What the re-delegation count reads at one cycle's looks of a trial."""

    spawns: Sequence[SpawnFacts]  # the trial agent's: every follow-up's source
    evaluated_at: datetime  # the pair windows' end → a window closed at or before it is counted
    recorded: Mapping[int, dict]  # the trial's recorded look payloads, by look number


class RosterSpawns(NamedTuple):
    """The installed roster's spawns from the baseline start, MANIFEST aliases folded onto stems."""

    by_type: dict[str, list[SpawnFacts]]
    tool_budget: int  # the one-spawn budget a gap's spawn is judged overran at


class AaEvidence(NamedTuple):
    window: AaWindow
    # roster stem → its spawns started in the window
    spawns: dict[str, list[SpawnFacts]]
    joins: tuple[int, int]  # (roster outcomes, joined ones)
    # spool → (lines read, lines without a row), NULL on a pre-column row; None = no count columns
    closes: dict[str, tuple[int | None, int | None]] | None
    is_decided: bool  # the start's instrument verdict row landed → read back, never decided again


class ArmedSpawn(NamedTuple):
    spawn: SpawnFacts
    arm: int  # the daemon's recomputation, the analysis authority; 1 = treatment
