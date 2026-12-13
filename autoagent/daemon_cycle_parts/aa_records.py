"""The record types and error classes of the A/A harness: its start, window, source, criterion,
look, restart and void records, the canary removal record, and the errors its readers raise.
Shapes only: the harness itself stays in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import NamedTuple

from daemon_cycle_parts.trial_records import TrialArms


class CanaryDirUnsafe(OSError):
    """A canary directory segment below the data root is a symlink or not a directory."""


class AaStateUnreadable(Exception):
    """The open-A/A state cannot be read this cycle."""


class AaFingerprintUnreadable(Exception):
    """The installed manifest cannot yield the A/A fingerprint → fails closed."""


class AaEvidenceUnreadable(Exception):
    """A source the A/A result needs is unavailable this cycle."""


class AaStart(NamedTuple):
    id: int
    is_closed: bool
    fingerprint: dict[str, str] | None  # None = recorded while unreadable
    window_start: datetime  # recorded_at of the start or its newest restart
    duration: dict  # the rule frozen in the start payload
    salt_id: int  # id of the start or its newest restart — the window's arm salt


class AaWindow(NamedTuple):
    start: datetime
    end: datetime
    days: int


class AaCriterion(NamedTuple):
    verdict: str
    detail: dict


class ToolUseReading(NamedTuple):
    """A look's tool_use band input over spawns with a recorded tool_use line."""

    shift: float  # mean tool uses, treatment − control
    sd: float  # pooled within-arm sample sd
    per_arm: int  # the smaller arm's count
    is_overage_primary: bool  # upward-only stop when True


class AaLook(NamedTuple):
    """One look of a trial fed the A/A: the primary metric's arms, each rate guardrail's, the tool_use reading."""

    arms: TrialArms
    guardrails: Mapping[str, TrialArms]
    tool_use: ToolUseReading | None = None  # None → no tool_use stop at this look


class AaRestart(NamedTuple):
    reason: str
    fingerprint: dict[str, str] | None


class AaVoid(NamedTuple):
    """A detected void of one A/A — also the pending record kept while the ledger refuses it."""

    start_id: int
    agent: str
    text_sha256: str | None  # None = no text the daemon could read


class InstallRefusedError(RuntimeError):
    """A writing run_cycle refused before any stage; message: _get_install_refusal's."""


class CanaryRemoval(NamedTuple):
    """Why an entry is removed, and the stage a removal fault is named under."""

    reason: str
    area: str
