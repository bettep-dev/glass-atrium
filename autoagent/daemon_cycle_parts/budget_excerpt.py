"""The injected turn-budget text for the pre-verify prompt: the budget blocks the SubagentStart
hook delivers, read from their marker pairs, and whether the hook's rosters deliver each one to
the target agent. A block that cannot be read, rosters that cannot be read and a target in no
roster each get a named line in place of a delivery claim.

Split out of daemon_cycle.py, which imports the names it calls from here; the marker, roster and
signal tables live in budget_family.py. `ga_paths` comes from hooks/, which daemon_cycle.py puts
on sys.path before it imports any part; imported by itself, this part needs the hooks directory
there. Nothing here reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only
the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Callable
from pathlib import Path, PurePosixPath

import ga_paths

from daemon_cycle_parts.budget_family import (
    BUDGET_BLOCK_MARKERS,
    BUDGET_BLOCK_ROSTERS,
    TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL,
    TURN_BUDGET_NOT_INJECTED_SIGNAL,
    TURN_BUDGET_ROSTER_SRC,
    TURN_BUDGET_SRC_NAME,
    TURN_BUDGET_UNREADABLE_SIGNAL,
)
from daemon_cycle_parts.paths import GLOBAL_RULES_FILE
from daemon_cycle_parts.verify_files import _get_scoped_dir

# -- injected turn-budget text (the pre-verify source the 4 C-slots cannot reach) --
#
# The four compliance slots resolve the matrix, GLOBAL_RULES, one scope-*.md and
# the target body. None of them can reach the turn-budget text the SubagentStart
# injector delivers: _AGENT_SCOPE_MAP resolves ONLY to scope-*.md files, and no
# slot resolves hooks/inject-scope-rules.sh. So a patch duplicating an already
# injected budget bullet reads to C4 as "a NEW rule consistent with the existing
# ones" — a clean PASS. This section attaches that text, budget-family only, so a
# non-budget prompt pays none of its tokens, and labels each block with whether the
# hook rosters actually inject it into the target agent.

def _get_turn_budget_src() -> Path:
    """Resolve the injected turn-budget source (``<base>/scoped/shared-turn-budget.md``).

    Through the C3/C4 ga_paths seam, never a HOME-hardcoded constant like the C1/C2
    file constants: the source is then cwd-independent and follows a redirected
    base root, the same guarantee _get_target_path documents.
    """
    return _get_scoped_dir() / TURN_BUDGET_SRC_NAME


def _read_marker_block(path: Path, start: str, end: str) -> str:
    """Return the lines BETWEEN a marker pair in ``path``, or "" on any miss.

    Deliberately mirrors hooks/inject-scope-rules.sh ``extract_block``, so two
    readers of one marker contract cannot drift apart unnoticed:
      - range selection is CONTAINMENT on a line (its ``sed -n /start/,/end/p``);
      - marker lines are dropped by WHOLE-LINE equality (its ``grep -vxF``);
      - a start with no end runs to EOF, as a sed range does;
      - absent file, unreadable file, or absent start marker → "" (fail-open).

    ONE divergence, stated rather than silent: a sed range RESTARTS, so a repeated
    marker pair yields every occurrence there and only the FIRST here. The source
    carries one pair per name, and a second pair is a corpus defect rather than a
    shape worth mirroring.
    """
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""

    opened = False
    kept: list[str] = []
    for line in lines:
        if not opened:
            opened = start in line
            continue
        if end in line:
            break
        kept.append(line)
    return "\n".join(line for line in kept if line != start)


def _get_budget_rosters() -> dict[str, frozenset[str]] | None:
    """Read each receiving roster from its one-line ``readonly <NAME>="..."`` hook declaration.

    ``None`` when the hook is unreadable or any declaration is missing, so no caller
    claims a delivery it could not read. A line-anchored local parse:
    scripts/agent_lifecycle/readers.py uses package-relative imports the daemon cannot take.
    """
    try:
        text = (ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC).read_text(encoding="utf-8")
    except OSError:
        return None
    rosters: dict[str, frozenset[str]] = {}
    for roster in BUDGET_BLOCK_ROSTERS.values():
        match = re.search(rf'^readonly {roster}="([^"]*)"$', text, re.MULTILINE)
        if match is None:
            return None
        rosters[roster] = frozenset(match.group(1).split())
    return rosters


def _get_agent_body_name(target_file: str) -> str | None:
    """The agent an ``agents/<name>.md`` target is the body of; ``None`` for any other target."""
    path = PurePosixPath(target_file or "")
    if path.parent.name != "agents" or path.suffix != ".md" or path.name == GLOBAL_RULES_FILE.name:
        return None
    return path.stem


def _injected_budget_excerpt(target_file: str) -> str:
    """Compose the budget blocks the hook injects, each labelled with its delivery to ``target_file``."""
    agent = _get_agent_body_name(target_file)
    if agent is None:
        return _compose_budget_blocks(
            BUDGET_BLOCK_MARKERS, lambda name: f"every {BUDGET_BLOCK_ROSTERS[name]} member"
        )
    rosters = _get_budget_rosters()
    if rosters is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: {TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL} — budget rosters "
            f"unreadable in {ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC}; "
            f"no block attached for {agent}\n"
        )
        return _get_delivery_unverified_line(agent)
    received = tuple(m for m in BUDGET_BLOCK_MARKERS if agent in rosters[BUDGET_BLOCK_ROSTERS[m[0]]])
    if not received:
        return (
            f"{TURN_BUDGET_NOT_INJECTED_SIGNAL}: {agent} is in no budget injection roster, so "
            "the hook delivers no budget block to it. Budget text in its own body is its "
            "designed path, and there is no injected text to compare a restatement against."
        )
    return _compose_budget_blocks(
        received, lambda name: f"THIS target agent ({agent}, a {BUDGET_BLOCK_ROSTERS[name]} member)"
    )


def _get_delivery_unverified_line(agent: str) -> str:
    """The slot line for rosters that could not be read — never a delivery claim."""
    src = ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC
    return (
        f"{TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL}: the injection rosters in {src} could "
        f"not be read, so whether any budget block reaches {agent} is unknown. No block "
        "is attached and none is claimed injected."
    )


def _compose_budget_blocks(
    markers: tuple[tuple[str, str, str], ...], recipient: Callable[[str], str]
) -> str:
    """Read each marker block and label it with the ``recipient`` the hook injects it into."""
    src = _get_turn_budget_src()
    parts: list[str] = []
    for name, start, end in markers:
        block = _read_marker_block(src, start, end)
        if not block.strip():
            sys.stderr.write(
                f"[daemon-cycle] WARN: {TURN_BUDGET_UNREADABLE_SIGNAL} — {name} block "
                f"empty or markers absent in {src}\n"
            )
            continue
        parts.append(f"[{name} — injected at spawn into {recipient(name)}]\n{block}")
    if not parts:
        return (
            f"{TURN_BUDGET_UNREADABLE_SIGNAL}: no injected turn-budget block resolved "
            f"from {src}, so this prompt cannot show what the target agent receives at spawn."
        )
    return "\n\n".join(parts)
