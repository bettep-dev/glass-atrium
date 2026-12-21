"""What the post-apply regression watch reads on disk about one applied proposal: the directory
its before-image was kept in, whether any line the applied diff added is still in the target, and
the WARN tail that names the restore path while the before-image exists.

daemon_cycle.py imports the names it calls from here. The before-image root is
read from the environment at call time, and its default is the `agents-bak` directory under
`install_tree._INSTALL_ROOT`, read by attribute at call time. The data root comes from `ga_paths` in
hooks/, which daemon_cycle.py puts on sys.path before it imports any part; imported by itself,
this part needs the hooks directory there. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py. The watch's
queries, its windows and its verdict stay in daemon_cycle.py.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import ga_paths

from daemon_cycle_parts import install_tree
from daemon_cycle_parts.diff_scans import _added_content_lines
from daemon_cycle_parts.diff_text import _get_diff_lines


def _backup_subdir_path(cycle_date: object, proposal_id: object) -> Path:
    """Per-proposal agents-bak before-image dir for an applied proposal.

    Derivation parity with daemon-apply.sh: BACKUP_DIR
    (${AUTOAGENT_BACKUP_DIR:-<root>/agents-bak}) + '<cycle>_p<id>'. Existence
    is the caller's check — retention prune may already have dropped the subdir.
    """
    default_root = install_tree._INSTALL_ROOT / "agents-bak"
    backup_root = os.environ.get("AUTOAGENT_BACKUP_DIR") or default_root
    return Path(backup_root) / f"{cycle_date}_p{proposal_id}"


def _is_applied_edit_gone(proposed_diff: str | None, target_file: str) -> bool:
    """True iff no added content line of the applied diff remains in the target body.

    Verbatim line match, blank adds ignored (`_added_content_lines`). A diff with
    no added content stays watched — its presence is undecidable. An unreadable or
    non-UTF-8 body holds none of the lines → True, with a named stderr line.
    """
    added = _added_content_lines(proposed_diff or "")
    if not added:
        return False
    target_path = Path(target_file)
    if not target_path.is_absolute():
        target_path = ga_paths.get_base_root() / target_path
    try:
        body_lines = set(_get_diff_lines(target_path.read_bytes().decode("utf-8")))
    except (OSError, UnicodeDecodeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] post-apply watch: target body unreadable — {target_path} "
            f"({type(exc).__name__}); its applied edit counts as gone\n"
        )
        return True
    return not any(line.rstrip("\n") in body_lines for line in added)


def _get_revert_hint(cycle_date: object, proposal_id: object) -> str:
    """WARN tail: the before-image restore path while it exists, else that it was pruned.

    A pruned before-image leaves no file to restore, and a 'reverted' status
    without a restore would record a revert that never happened — so the
    pruned branch names no revert path.
    """
    detection_only = (
        "DETECTION-ONLY — no auto-revert, no status mutation, no safety-queue insert; "
        "loop event emitted"
    )
    backup_subdir = _backup_subdir_path(cycle_date, proposal_id)
    if not backup_subdir.is_dir():
        return (
            "before-image: pruned by agents-bak retention — no file revert path; "
            f"{detection_only}"
        )
    return (
        f"before-image: {backup_subdir}; {detection_only}; revert path (human/CLI): "
        "restore the agent file from the before-image, then psql: "
        "UPDATE core.autoagent_proposals SET status='reverted' "
        f"WHERE id={proposal_id}"
    )
