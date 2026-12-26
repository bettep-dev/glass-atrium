"""The files the compliance verifier judges a patch against: the agent → scope file map, the
scope-*.md a target agent resolves to (axis C3) and the target agent file itself (axis C4). Both
resolve through the `ga_paths` base root, and a miss of either is one named WARN line.

The pre-verify prompt builder calls the two resolvers. daemon_cycle.py's guardrail count reads
the map; the other names it only re-exports, for tests. `ga_paths` comes from hooks/, which
daemon_cycle.py puts on sys.path before it imports any part; imported by itself, this part needs
the hooks directory there. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from pathlib import Path

import ga_paths

# Agent → scope file (core-compliance-matrix.md Scope Legend); two readers:
# - axis C3 (_scope_file_for_agent): the scope-*.md the verifier judges against
# - k (get_guardrail_count): a non-DEV scope file → 3 guardrails, no verified_fail
# - an agent the map does not name: C3 unresolved (loud), k 4 — verified_fail stays on
_DEV_SCOPE_FILE = "scope-dev.md"
_AGENT_SCOPE_MAP: dict[str, str] = {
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
