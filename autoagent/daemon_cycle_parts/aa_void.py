"""The A/A void: the sweep of the canary directory against the open A/A, the void that closes the
A/A when a roster canary does not hold its text, the void row in the trial ledger, and the pending
void record that holds the A/A while the ledger has not taken the row. A fault is one WARN line
under the A/A stage's area.

Split out of daemon_cycle.py, which imports the names it calls from here. The trial-ledger names
are read through `pg_access` by attribute at call time, so a test's patch of
`daemon_cycle.pg_access.X` reaches this part. The data root comes from `ga_paths` in hooks/, which
daemon_cycle.py puts on sys.path before it imports any part; imported by itself, this part needs
the hooks and scripts directories there. Nothing here reads a daemon_cycle global: a test's patch
of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import ga_paths

from daemon_cycle_parts import pg_access
from daemon_cycle_parts.aa_contract import AA
from daemon_cycle_parts.aa_ledger import _write_aa_row
from daemon_cycle_parts.aa_records import AaStart, AaVoid
from daemon_cycle_parts.canary_files import (
    CANARY,
    _delete_canaries,
    _get_canary_files,
    _get_canary_path,
    _read_canary_bytes,
)
from daemon_cycle_parts.canary_text import _get_canary_text, _get_foreign_text_sha256
from daemon_cycle_parts.stage_log import _describe_fault, _warn_aa


def _sweep_aa_canaries(latest: AaStart, roster: frozenset[str]) -> bool:
    """Check the canary directory against the open A/A before any rewrite. An entry not named
    exactly as a roster agent's canary, or one the hook refuses unread, is removed. Any other
    roster file the hook may deliver, so one not confirmed to hold the A/A's text voids the A/A —
    a parse the daemon's Python cannot finish included, since jq parses more — and every file is
    removed. True = voided."""
    # str equality on listed names = byte equality (fsdecode is reversible), never volume folding
    roster_names = {_get_canary_path(agent).name: agent for agent in roster}
    for path in _get_canary_files():
        agent = roster_names.get(path.name)
        if agent is None:
            _delete_canaries([path], "not an open A/A roster agent's exact canary name")
            continue
        raw = _read_canary_bytes(path)
        if raw is None:
            _delete_canaries([path], "unreadable as the hook's file contract")
            continue
        text = _get_canary_text(raw)
        if text != CANARY.AA_TEXT:
            _void_aa(latest, agent, _get_foreign_text_sha256(text))
            return True
    return False


def _void_aa(latest: AaStart, agent: str, text_sha256: str | None) -> None:
    """Close the A/A with a void result, then remove every canary file. A void the ledger does not
    take stays pending: run_aa_stage retries it before any canary renewal, so the A/A cannot pass
    meanwhile. text_sha256 None = no text the daemon could read."""
    void = AaVoid(latest.id, agent, text_sha256)
    is_recorded = _write_aa_void(void)
    if is_recorded:
        _delete_pending_void()
    else:
        _put_pending_void(void)
    reason = "voided" if is_recorded else "void not recorded"
    _delete_canaries(_get_canary_files(), f"A/A {latest.id} {reason}")


def _write_aa_void(void: AaVoid) -> bool:
    """The void aa-result row → True when it landed; a void the ledger did not take WARNs."""
    label = void.text_sha256 or "(unreadable)"
    dedupe_key = f"{pg_access.TRIAL_LEDGER.EVENT.AA_RESULT}:{void.start_id}"
    detail = {"reason": CANARY.VOID_REASON, "agent": void.agent, "text_sha256": void.text_sha256}
    payload = {"overall": AA.VERDICT.VOID, "void": detail}
    if _write_aa_row(pg_access.TRIAL_LEDGER.EVENT.AA_RESULT, payload, dedupe_key) == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: A/A {void.start_id} voided — {void.agent}'s canary text "
            f"{label} is not the A/A's ({dedupe_key})\n"
        )
        return True
    _warn_aa(
        f"A/A {void.start_id} void not recorded: {void.agent}'s canary text {label} is not "
        "the A/A's",
        "it stays pending — no canary is renewed and no result lands until a cycle records it",
    )
    return False


def _retry_pending_void(latest: AaStart) -> bool:
    """A void an earlier ingest or sweep detected and the ledger did not take → retried, True: the
    stage ends there, so no canary is renewed and no result decided until it lands. A pending
    record that cannot be read holds the A/A the same way."""
    path = _get_pending_void_path()
    try:
        pending = _read_pending_void(path)
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        _warn_aa(
            f"A/A {latest.id} pending void {path} unreadable: {_describe_fault(exc)}",
            "no canary is renewed and no result lands while it stays unread",
        )
        _delete_canaries(_get_canary_files(), f"A/A {latest.id} void not recorded")
        return True
    if pending is None:
        return False
    if pending.start_id != latest.id:  # an A/A opens only after the previous one's result
        _delete_pending_void()
        return False
    _void_aa(latest, pending.agent, pending.text_sha256)
    return True


def _get_pending_void_path() -> Path:
    return ga_paths.get_data_root().joinpath(*CANARY.SEGMENTS.PENDING_VOID)


def _read_pending_void(path: Path) -> AaVoid | None:
    """None when no void is pending. Raises OSError, ValueError, TypeError or RecursionError (a
    body nested past the parser's depth limit) on a record not readable as one."""
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    pending = AaVoid(**record)
    if not (
        isinstance(pending.start_id, int)
        and isinstance(pending.agent, str)
        and isinstance(pending.text_sha256, (str, type(None)))
    ):
        raise TypeError(f"{path.name} is not an A/A void record")
    return pending


def _put_pending_void(void: AaVoid) -> None:
    """Written whole — a temp file, then a rename — so a later read sees the record or none."""
    path = _get_pending_void_path()
    temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp.write_text(json.dumps(void._asdict()), encoding="utf-8")
        temp.replace(path)
    except OSError as exc:
        _warn_aa(
            f"A/A {void.start_id} pending void not kept at {path}: {_describe_fault(exc)}",
            "no later cycle retries it",
        )


def _delete_pending_void() -> None:
    path = _get_pending_void_path()
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:
        _warn_aa(
            f"pending void {path} not removed: {_describe_fault(exc)}",
            "it is dropped once a newer A/A opens",
        )
