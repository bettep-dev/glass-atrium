"""The delivery-manifest log's text contract and the pure readings of it: the MANIFEST namespace
(log and spool names, the line pattern, the column bounds and the two query texts), the line and
spool parsers that turn log bytes into ManifestRow records, the row-to-trial tests of the binding
step, the ingest lock's path and the skipped-ingest result. The ingest, the rotation and every PG
read or write stay in daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only, so
it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global or the
environment: a test's patch of `daemon_cycle.X` and a reload of daemon_cycle reach only the code
that stays in daemon_cycle.py.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import re
import sys
from types import SimpleNamespace

from daemon_cycle_parts.manifest_records import (
    DeliveryBinding,
    ManifestExposure,
    ManifestIngest,
    ManifestRow,
    ManifestSpoolClose,
    TrialBinding,
)


MANIFEST = SimpleNamespace(
    LOG_NAME="inject-scope-rules.manifest.log",
    # Spool name contract shared with hooks/inject-scope-rules.sh → INJECT_MANIFEST_SPOOL_SUFFIX_RE.
    SPOOL_SUFFIX_RE=re.compile(r"[0-9]{8}T[0-9]{6}Z\.[0-9]+\.spool"),
    # Lesson fields: the v1.0.1 hook's shape, still in upgrading installs' live logs.
    # Exposure fields (inject-scope-rules.sh → get_canary_exposure_fields): a form no column holds → no match.
    # Digit caps = COLUMN_MAX widths → int() never meets a run past its 4300-digit limit (Python ≥3.11).
    LINE_RE=re.compile(
        r"(?P<ts>\S+) \[inject-scope-rules\] MANIFEST agent_id=(?P<agent_id>\S+)"
        r"(?: session_id=(?P<session_id>\S+))? agent=(?P<agent>\S+)"
        r" ctx_bytes=(?P<ctx_bytes>[0-9]{1,10})(?: digest=\S+)?"
        r"(?: lessons=\S+ lesson_truncated=[0-9]+)?"
        r"(?: arm=(?P<arm>[01]|none) salt_id=(?P<salt_id>0|[1-9][0-9]{0,18}|none)"
        r" delivered=(?P<delivered>[01]) delivered_hash=(?P<delivered_hash>[0-9a-f]{64}|none))?"
        r" blocks=(?P<blocks>.*)"
    ),
    NONE_VALUE="none",
    UNKNOWN_ID="unknown",
    AGENT_TYPE_MAX_CHARS=64,
    # PostgreSQL column types: ctx_bytes INTEGER, salt_id BIGINT.
    COLUMN_MAX=SimpleNamespace(INTEGER=2**31 - 1, BIGINT=2**63 - 1),
    STORED_OFFSETS_SQL="SELECT line_offset FROM core.spawn_manifest WHERE spool = %(spool)s",
    # The migration adding arm, salt_id, delivered and delivered_hash.
    EXPOSURE_MIGRATION="20261009000000_add_spawn_manifest_arm_fields",
    # every open trial's stored delivered rows of another canary text, in one statement
    # three parallel arrays, one element per trial: agent (hook_path_safe_key form), commit, hash
    # IS DISTINCT FROM: a delivered row with no hash is another text's row, which <> would drop
    OTHER_HASH_ROWS_SQL=(
        "SELECT m.spool, m.line_offset, m.agent_id, m.agent_type, m.session_id, m.started_at, "
        "m.ctx_bytes, m.blocks, m.arm, m.salt_id, m.delivered, m.delivered_hash "
        "FROM core.spawn_manifest m JOIN unnest("
        "%(agents)s::text[], %(floors)s::timestamptz[], %(hashes)s::text[]"
        ") AS trial(agent, floor, text_sha256) ON m.agent_type = trial.agent "
        "WHERE m.delivered AND m.started_at >= trial.floor "
        "AND m.delivered_hash IS DISTINCT FROM trial.text_sha256 ORDER BY m.id"
    ),
)
MANIFEST_SPOOL_CLOSED_EVAL_RESULT = "manifest-spool-closed"


class ManifestExposureAbsent(Exception):
    """core.spawn_manifest has no exposure columns: no stored row says what was delivered."""

    def __init__(self) -> None:
        super().__init__(
            "core.spawn_manifest has no exposure columns "
            f"(apply migration {MANIFEST.EXPOSURE_MIGRATION})"
        )


def get_manifest_ingest_lock_path(live_log: Path) -> Path:
    """The lock serializing ingests of one live log; beside it, so every install resolves it alike."""
    return live_log.with_name(f"{live_log.name}.ingest.lock")


def _skip_manifest_ingest(reason: str) -> ManifestIngest:
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest ingest skipped — {reason}; "
        "spools and the live log left as they were\n"
    )
    return ManifestIngest(status=f"skipped:{reason}")


def _find_manifest_spools(live_log: Path) -> list[Path]:
    prefix = f"{live_log.name}."
    return sorted(
        path
        for path in live_log.parent.glob(f"{live_log.name}.*.spool")
        if MANIFEST.SPOOL_SUFFIX_RE.fullmatch(path.name.removeprefix(prefix))
    )


def _get_lines_without_row(close: ManifestSpoolClose) -> int:
    return max(0, close.lines_read - close.rows_present)


def _get_start_instant(value: str | None) -> datetime | None:
    """The start record's started_at; unreadable → None, so no row is filed at a guessed start."""
    try:
        return datetime.fromisoformat(value) if isinstance(value, str) else None
    except ValueError:
        return None


def _get_row_trial(row: ManifestRow, binding: DeliveryBinding) -> TrialBinding | None:
    """The agent's open trial when the row started at or after its commit's second."""
    trial = binding.trials.get(row.agent_type)
    if trial is None or row.started_at < _get_trial_floor(trial):
        return None
    return trial


def _get_trial_floor(trial: TrialBinding) -> datetime:
    """The commit's second: a MANIFEST started_at carries whole seconds, recorded_at finer."""
    return trial.committed_at.replace(microsecond=0)


def _is_trial_hash(row: ManifestRow, binding: DeliveryBinding) -> bool:
    return row.delivered_hash == binding.trials[row.agent_type].text_sha256


def _get_manifest_rows(data: bytes, *, is_final: bool) -> tuple[list[ManifestRow], int]:
    """Spool bytes → (rows, lines read); line_offset = the 0-based line ordinal.

    An unterminated last line may still be mid-append, so only the final re-read takes it.
    """
    lines = data.split(b"\n")
    tail = lines.pop()
    if is_final and tail:
        lines.append(tail)
    rows = [
        row
        for offset, raw in enumerate(lines)
        if (row := _get_manifest_row(offset, raw.decode("utf-8", "replace"))) is not None
    ]
    return rows, len(lines)


def _get_manifest_row(offset: int, line: str) -> ManifestRow | None:
    match = MANIFEST.LINE_RE.fullmatch(line)
    # NUL: psycopg refuses it in a text field → the spool's insert fails every cycle.
    if match is None or "\x00" in line:
        return None
    try:
        started_at = datetime.strptime(match["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc
        )
    except ValueError:
        return None
    ctx_bytes = int(match["ctx_bytes"])
    agent_type = match["agent"]
    exposure = _get_manifest_exposure(match)
    if not _is_manifest_row_insertable(ctx_bytes, agent_type, exposure[1]):
        return None
    return ManifestRow(
        offset,
        _get_manifest_id(match["agent_id"]),
        agent_type,
        _get_manifest_id(match["session_id"]),
        started_at,
        ctx_bytes,
        match["blocks"],
        *exposure,
    )


def _is_manifest_row_insertable(ctx_bytes: int, agent_type: str, salt_id: int | None) -> bool:
    # Over a spawn_manifest column bound → uninsertable → no row, not a stuck spool.
    return (
        ctx_bytes <= MANIFEST.COLUMN_MAX.INTEGER
        and len(agent_type) <= MANIFEST.AGENT_TYPE_MAX_CHARS
        and (salt_id is None or salt_id <= MANIFEST.COLUMN_MAX.BIGINT)
    )


def _get_manifest_id(value: str | None) -> str | None:
    return None if value in (None, MANIFEST.UNKNOWN_ID) else value


def _get_manifest_exposure(match: re.Match[str]) -> ManifestExposure:
    if match["delivered"] is None:
        return (None, None, None, None)
    return (
        _get_manifest_number(match["arm"]),
        _get_manifest_number(match["salt_id"]),
        match["delivered"] == "1",
        None if match["delivered_hash"] == MANIFEST.NONE_VALUE else match["delivered_hash"],
    )


def _get_manifest_number(value: str) -> int | None:
    return None if value == MANIFEST.NONE_VALUE else int(value)
