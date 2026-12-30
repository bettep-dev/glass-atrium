"""The files the compliance verifier judges a patch against: the agent → scope file map, the
scope-*.md a target agent resolves to (axis C3) and the target agent file itself (axis C4). All
three resolve through the `ga_paths` base root, and a miss of either file is one named WARN line.

The pre-verify prompt builder calls the two resolvers. daemon_cycle.py's guardrail count reads
the map; the other names it only re-exports, for tests. `ga_paths` comes from hooks/, which
daemon_cycle.py puts on sys.path before it imports any part; imported by itself, this part needs
the hooks directory there. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Iterator, Mapping
from pathlib import Path

import ga_paths

_DEV_SCOPE_FILE = "scope-dev.md"
# Agent → scope file of the shipped agents: the fallback for one the registry does not answer for.
_SHIPPED_SCOPE_FILES: dict[str, str] = {
    # DEV scope
    "glass-atrium-dev-front": "scope-dev.md",
    "glass-atrium-dev-react": "scope-dev.md",
    "glass-atrium-dev-angular": "scope-dev.md",
    "glass-atrium-dev-gsap": "scope-dev.md",
    "glass-atrium-dev-android": "scope-dev.md",
    "glass-atrium-dev-nestjs": "scope-dev.md",
    "glass-atrium-dev-node": "scope-dev.md",
    "glass-atrium-dev-python": "scope-dev.md",
    "glass-atrium-dev-db": "scope-dev.md",
    "glass-atrium-dev-rag": "scope-dev.md",
    "glass-atrium-dev-animator": "scope-dev.md",
    "glass-atrium-dev-shell": "scope-dev.md",
    "glass-atrium-dev-swift": "scope-dev.md",
    "glass-atrium-dev-aws": "scope-dev.md",
    # META scope
    "glass-atrium-meta-prompt-engineer": "scope-meta.md",
    "glass-atrium-meta-agent": "scope-meta.md",
    # DESIGN scope
    "glass-atrium-design-designer": "scope-design.md",
    # RESEARCH / PLANNING / REPORT
    "glass-atrium-intel-researcher": "scope-research.md",
    "glass-atrium-intel-planner": "scope-planning.md",
    "glass-atrium-intel-reporter": "scope-report.md",
    # QA scope
    "glass-atrium-qa-code-reviewer": "scope-qa.md",
    "glass-atrium-qa-debugger": "scope-qa.md",
    # SECURITY / WIKI
    "glass-atrium-sec-guard": "scope-security.md",
    "glass-atrium-wiki-curator": "scope-wiki.md",
}

# Closed set: no registry value but a scoped/scope-*.md path reaches axis C3.
_REGISTRY_SCOPE = re.compile(r"scoped/(scope-[a-z-]+\.md)")


class _AgentScopeMap(Mapping[str, str]):
    """Agent → scope file: the registry's `rules.scope` over the shipped list. Two readers:

    - axis C3 (_scope_file_for_agent): the scope-*.md the verifier judges against
    - k (get_guardrail_count): a non-DEV scope file → 3 guardrails, no verified_fail

    An agent neither source names: C3 unresolved (loud), k 4 — verified_fail stays on.
    The registry is read at each use, as `ga_paths` resolves: importing this part reads no install.
    """

    def __getitem__(self, agent: str) -> str:
        return self._read_scope_files()[agent]

    def __iter__(self) -> Iterator[str]:
        return iter(self._read_scope_files())

    def __len__(self) -> int:
        return len(self._read_scope_files())

    def _read_scope_files(self) -> dict[str, str]:
        return {**_SHIPPED_SCOPE_FILES, **_read_registry_scope_files()}


def _read_registry_scope_files() -> dict[str, str]:
    """Agent → scope file of every registry row that names one; {} and a WARN when unreadable."""
    registry = ga_paths.get_base_root() / "agent-registry.json"
    try:
        rows = json.loads(registry.read_text(encoding="utf-8"))["agents"].items()
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] WARN: agent registry {registry} not readable "
            f"({type(exc).__name__}); scope files come from the shipped list alone\n"
        )
        return {}
    named = {agent: _find_row_scope_file(row) for agent, row in rows}
    return {agent: scope_file for agent, scope_file in named.items() if scope_file}


def _find_row_scope_file(row: object) -> str | None:
    rules = row.get("rules") if isinstance(row, dict) else None
    scope = rules.get("scope") if isinstance(rules, dict) else None
    match = _REGISTRY_SCOPE.fullmatch(scope) if isinstance(scope, str) else None
    return match[1] if match else None


_AGENT_SCOPE_MAP: Mapping[str, str] = _AgentScopeMap()


# Named signal for an unresolvable C3 scope file, carried on BOTH the stderr
# channel and the prompt body. A neutral "(file not available)" excerpt reads to
# the verifier as an axis it inspected and cleared, so the miss needs a name the
# log side and the verifier can each key on (Precondition Loud-Fail).
SCOPE_UNRESOLVED_SIGNAL = "SCOPE-FILE-UNRESOLVED"


def _get_scoped_dir() -> Path:
    """Resolve the live scope-*.md store (``<base>/scoped``).

    Distinct from DEFAULT_RULES_DIR, which carries the core-* and orchestrator
    rules only — no scope-*.md is reachable there.
    """
    return ga_paths.get_base_root() / "scoped"


def _scope_file_for_agent(agent: str) -> Path | None:
    """Return the scope-*.md path for the target agent, or None if unresolved.

    Both miss kinds — agent absent from the map, and mapped path not a readable
    file — are loud, because a blind C3 axis is indistinguishable from a
    verified one at every downstream surface. The readability half uses the same
    ``is_file`` test as the C4 sibling ``_get_target_path``: an ``exists`` test
    admits a directory, whose read error reaches C3 as a neutral excerpt with no
    verdict attached — the exact blind axis this signal exists to eliminate.
    """
    relative = _AGENT_SCOPE_MAP.get(agent)
    if not relative:
        sys.stderr.write(
            f"[daemon-cycle] WARN: {SCOPE_UNRESOLVED_SIGNAL} — agent {agent!r} has no "
            "agent→scope map entry; C3 has no scope file to judge against\n"
        )
        return None

    scoped_dir = _get_scoped_dir()
    candidate = scoped_dir / relative
    if not candidate.is_file():
        sys.stderr.write(
            f"[daemon-cycle] WARN: {SCOPE_UNRESOLVED_SIGNAL} — {relative} absent from "
            f"{scoped_dir} (agent {agent!r}); C3 has no scope file to judge against\n"
        )
        return None
    return candidate


# Named signal for an unresolvable C4 target file, carried on BOTH channels for
# the same reason C3 carries one.
TARGET_UNRESOLVED_SIGNAL = "TARGET-FILE-UNRESOLVED"


def _get_target_path(target_file: str) -> Path | None:
    """Resolve the C4 target agent file, independent of process cwd.

    The updater hands a repo-relative ``agents/<name>.md``. Resolved against cwd
    that yields two wrong outcomes: the not-available placeholder from an
    unrelated cwd, and — worse — the RELEASE copy whenever cwd happens to be a
    repo root, which renders a plausible excerpt of a file that is not the live
    target. A relative path therefore anchors on the ga_paths base root, the
    same seam C3 resolves through, and a miss is loud rather than neutral.
    """
    candidate = Path(target_file)
    if not candidate.is_absolute():
        candidate = ga_paths.get_base_root() / candidate
    if not candidate.is_file():
        sys.stderr.write(
            f"[daemon-cycle] WARN: {TARGET_UNRESOLVED_SIGNAL} — {target_file!r} resolved "
            f"to {candidate}, which is not a readable file; C4 has no target body to "
            "judge against\n"
        )
        return None
    return candidate
