"""The pre-verify prompt for one patch: the rule, scope and target excerpts read as whole
heading blocks under a bound, the directive each unresolved or empty axis gets in place of an
excerpt, and the injected turn-budget text for a budget-family patch.

Split out of daemon_cycle.py, which imports the builder from here; the prompt template and the
empty-file directive live in pre_verify_text.py, the file resolution in verify_files.py and the
budget text in budget_excerpt.py. The two rule files come from paths.py: a test that points
the builder at another rules file replaces `GLOBAL_RULES_FILE` on this module. Nothing here
reads a daemon_cycle global: a test's patch of `daemon_cycle.X` reaches only the code that
stays in daemon_cycle.py.
"""

from __future__ import annotations

import sys
from pathlib import Path

from daemon_cycle_parts.budget_excerpt import _injected_budget_excerpt
from daemon_cycle_parts.budget_family import TURN_BUDGET_NOT_APPLICABLE, match_budget_family
from daemon_cycle_parts.markdown_anchor import _split_heading_blocks
from daemon_cycle_parts.models import PatchProposal, Pattern
from daemon_cycle_parts.paths import COMPLIANCE_MATRIX_FILE, GLOBAL_RULES_FILE
from daemon_cycle_parts.pre_verify_text import (
    DIFF_EXCERPT_CHAR_CAP,
    SCOPE_EMPTY_SIGNAL,
    TARGET_EMPTY_SIGNAL,
    _PRE_VERIFY_PROMPT_TEMPLATE,
    _diff_excerpt,
    _empty_excerpt_directive,
)
from daemon_cycle_parts.prompt_memory import _neutralize_field
from daemon_cycle_parts.verify_files import (
    SCOPE_UNRESOLVED_SIGNAL,
    TARGET_UNRESOLVED_SIGNAL,
    _get_target_path,
    _scope_file_for_agent,
)

# Runaway bounds for the verifier prompt's rule/target excerpts — NOT content
# caps. The excerpts are composed of WHOLE heading blocks, so a bound below the
# corpus size blinds the verifier to every block past it (the canonical Turn
# Budget section of GLOBAL_RULES.md sits well past 6000 chars). Sized above the
# generator-view headroom floor — twice the 51,401-char maximum
# first-editable-region-to-end span over the registry agent corpus — so no live
# body reaches it.
RULE_EXCERPT_CHAR_CAP = 120_000
TARGET_AGENT_EXCERPT_CHAR_CAP = 120_000


def _read_sections(path: Path | None, cap: int) -> str:
    """Read a text file as WHOLE markdown heading blocks bounded by `cap` chars.

    A character slice cuts mid-section, and a section the verifier sees only the
    head of reads as a section carrying no rule to violate. Blocks are taken in
    file order until the next would cross `cap`; an oversized FIRST block is kept
    whole, because an excerpt of nothing is worse than one over the bound. Either
    departure is loud on stderr and inside the excerpt itself.

    An empty file returns "" so the caller's emptiness check still fires.
    """
    if path is None or not path.exists():
        return "(file not available)"
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return f"(read error: {exc})"
    if len(text) <= cap:
        return text

    blocks = _split_heading_blocks(text)
    kept: list[str] = []
    used = 0
    for block in blocks:
        if kept and used + len(block) > cap:
            break
        kept.append(block)
        used += len(block)

    dropped = len(blocks) - len(kept)
    if dropped:
        note = (
            f"[TRUNCATED: {dropped} whole heading block(s) dropped at the "
            f"{cap}-char excerpt bound]"
        )
    else:
        note = f"[OVERSIZED: one heading block exceeds the {cap}-char excerpt bound; kept whole]"
    sys.stderr.write(f"[daemon-cycle] WARN: {note} — {path}\n")
    return "".join(kept) + f"\n{note}\n"


def _build_pre_verify_prompt(
    patch: PatchProposal,
    pattern: Pattern,
) -> str:
    """Compose the 4-axis verification prompt with rule excerpts injected.

    Idempotent — same inputs (patch, pattern, on-disk rule files) produce the
    same prompt text. Excerpts are deterministic (whole heading blocks taken in
    file order under a fixed bound), so retries against the same diff hit
    identical bytes.
    """
    target_path = _get_target_path(patch.target_file)
    if target_path is None:
        # Same reasoning as the C3 slot: an excerpt-missing note reads to the
        # verifier as an axis it inspected and cleared.
        target_file_name = f"{TARGET_UNRESOLVED_SIGNAL} ({patch.target_file})"
        target_agent_excerpt = (
            f"{TARGET_UNRESOLVED_SIGNAL}: no target agent file resolved for "
            f"{patch.target_file}. C4 cannot be judged from this prompt — answer "
            "C4: FAIL."
        )
    else:
        target_file_name = str(target_path)
        target_agent_excerpt = _read_sections(target_path, TARGET_AGENT_EXCERPT_CHAR_CAP)
        if not target_agent_excerpt.strip():
            target_file_name = f"{TARGET_EMPTY_SIGNAL} ({patch.target_file})"
            target_agent_excerpt = _empty_excerpt_directive(
                TARGET_EMPTY_SIGNAL, "C4", "target agent file", target_path
            )

    scope_path = _scope_file_for_agent(pattern.agent)
    if scope_path is None:
        # Directing the verdict is the point: told only that the excerpt is
        # missing, a verifier reports "no violation found" and PASSes an axis it
        # never read.
        scope_file_name = f"{SCOPE_UNRESOLVED_SIGNAL} ({pattern.agent})"
        scope_excerpt = (
            f"{SCOPE_UNRESOLVED_SIGNAL}: no scope file resolved for {pattern.agent}. "
            "C3 cannot be judged from this prompt — answer C3: FAIL."
        )
    else:
        scope_file_name = scope_path.name
        scope_excerpt = _read_sections(scope_path, RULE_EXCERPT_CHAR_CAP)
        if not scope_excerpt.strip():
            scope_file_name = f"{SCOPE_EMPTY_SIGNAL} ({pattern.agent})"
            scope_excerpt = _empty_excerpt_directive(
                SCOPE_EMPTY_SIGNAL, "C3", "scope file", scope_path
            )

    return _PRE_VERIFY_PROMPT_TEMPLATE.format(
        target_agent=pattern.agent,
        target_file=target_file_name,
        pattern_label=_neutralize_field(pattern.label),
        diff=_diff_excerpt(patch.proposed_diff, DIFF_EXCERPT_CHAR_CAP),
        patch_rationale=patch.rationale[:400],
        compliance_matrix_excerpt=_read_sections(COMPLIANCE_MATRIX_FILE, RULE_EXCERPT_CHAR_CAP),
        global_rules_excerpt=_read_sections(GLOBAL_RULES_FILE, RULE_EXCERPT_CHAR_CAP),
        scope_file_name=scope_file_name,
        scope_excerpt=scope_excerpt,
        target_agent_excerpt=target_agent_excerpt,
        turn_budget_excerpt=_turn_budget_excerpt_for(patch, pattern),
    )


def _turn_budget_excerpt_for(patch: PatchProposal, pattern: Pattern) -> str:
    """Attach the injected turn-budget blocks for a budget-family patch only.

    Every other prompt gets the not-applicable line instead: the blocks are only
    ever relevant to a patch that could duplicate them, and attaching them to all
    prompts would spend the excerpt budget on text no axis would use.
    """
    if match_budget_family(pattern.label, patch.target_file, patch.proposed_diff) is None:
        return TURN_BUDGET_NOT_APPLICABLE
    return _injected_budget_excerpt(patch.target_file)
