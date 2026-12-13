"""The record types of the delivery-manifest ingest: a spooled manifest row and its stored form,
the spool close, the delivery and trial bindings, and the ingest's result records. Shapes only:
the ingest and its PG writes stay in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import NamedTuple, Optional

from daemon_cycle_parts.aa_records import AaStart


# Optional, not `str | None`: an install's CLT python3 3.9 cannot evaluate the union.
# arm, salt id, delivered, delivered hash — all None on a line predating the fields.
ManifestExposure = tuple[Optional[int], Optional[int], Optional[bool], Optional[str]]  # noqa: UP045


class ManifestRow(NamedTuple):
    """One MANIFEST line in core.spawn_manifest column order, the spool column excluded."""

    line_offset: int
    agent_id: str | None
    agent_type: str
    session_id: str | None
    started_at: datetime
    ctx_bytes: int
    blocks: str
    arm: int | None
    salt_id: int | None
    delivered: bool | None
    delivered_hash: str | None


class StoredManifestRow(NamedTuple):
    """A row read back from core.spawn_manifest, with the spool that names its line."""

    spool: str
    row: ManifestRow


@dataclass
class ManifestSpoolClose:
    """One spool's final re-read, recorded at its unlink."""

    spool: str
    lines_read: int
    rows_present: int


@dataclass
class DeliveryBinding:
    """One ingest's open-A/A state for its delivered rows: read at the first, voided at most once."""

    agents_dir: Path
    is_read: bool = False
    roster: frozenset[str] = frozenset()  # roster agents in the hook_path_safe_key form
    latest: AaStart | None = None
    fault: str | None = None  # set → no row is bound this ingest
    is_voided: bool = False
    trials: dict[str, TrialBinding] = field(default_factory=dict)  # agent → its open live trial
    voided: set[str] = field(default_factory=set)  # trial keys voided this ingest


class TrialBinding(NamedTuple):
    """An open live trial as the ingest binds to it."""

    agent: str
    key: str
    pattern_id: int | None
    text_sha256: str | None
    committed_at: datetime  # the pre-registration's recorded_at
    started_at: datetime | None  # None = no start record readable


class SaltRows(NamedTuple):
    """One salt read: the A/A salt ids, and each decided live pre-registration's (agent, hash)."""

    aa_ids: frozenset[int]
    decided: dict[int, tuple[str, str | None]]


class TrialVoid(NamedTuple):
    """A trial-leg foreign-hash void, named by the delivered row that voids the trial."""

    key: str
    agent: str
    pattern_id: int | None
    text_sha256: str | None  # None = no hash the hook recorded
    spool: str
    line_offset: int


@dataclass
class ManifestIngest:
    """One cycle's ingest: ``status`` is ``ok`` or ``skipped:<reason>``."""

    status: str
    closed: list[ManifestSpoolClose] = field(default_factory=list)
    rotated_to: str | None = None


class UnjudgedRows(NamedTuple):
    """An ingest's delivered rows the racing predicate judges."""

    foreign: list[ManifestRow]  # in an open trial, another hash than the trial's
    outside: list[ManifestRow]  # bound to no open trial or A/A
