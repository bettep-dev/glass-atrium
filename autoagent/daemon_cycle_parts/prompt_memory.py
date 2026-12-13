"""The generator prompt's memory blocks: an agent's recent failed pre-verify verdicts and the
edits it already landed, each rendered under a hard character cap, and the sanitizer every
free-text field passes through on its way into a prompt.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from daemon_cycle_parts.diff_text import _get_diff_line_kinds
from daemon_cycle_parts.haiku_text import flatten_log_field
from daemon_cycle_parts.pre_verify_text import COMPLIANCE_AXIS_KEYS


# Optimizer-side memory (SkillOpt R2): the consolidated generation prompt
# prepends this agent's recent pre_verify-FAILED diff shapes so the generator
# learns to avoid known-bad patterns. HARD char cap (mirrors the 6000-char
# excerpt caps above) keeps the prepended block from pushing prompt cost past
# PRE_VERIFY_MAX_BUDGET_USD — truncation is loud, never advisory.
PRE_VERIFY_FAILURES_CHAR_CAP = 4000
PRE_VERIFY_FAILURES_LIMIT = 8

# The other half of that memory: what this agent successfully LANDED. Without it
# the generator recalls only a slice of its failures and nothing of its
# successes, and re-proposes what is already in the body. Same HARD cap
# discipline as the failure block — the two share one prompt's budget.
LANDED_HISTORY_CHAR_CAP = 4000
LANDED_HISTORY_LIMIT = 5
LANDED_HISTORY_ENTRY_CHAR_CAP = 400


def _neutralize_field(text: str, *, cap: int = 160) -> str:
    """Flatten newlines then repr-quote agent-authored free-text for prompt injection.

    Agent-authored summary/label originate from [COMPLETION] blocks that are
    influenceable by tool outputs / fetched URLs / file content (untrusted relay).
    Flattening embedded newlines collapses any line-start RATIONALE:/DIFF:/'--- a/'
    /'+++ b/'/@@ marker so no fake diff/response anchor survives at line-start, and
    the repr-quote (mirroring the adjacent confidence!r/metric_pass!r) delimits the
    value — preserving every semantic word the generation-Haiku needs (LLM01).
    """
    return repr(" ".join((text or "")[:cap].splitlines()))


def _render_pre_verify_failures_block(
    rows: list[tuple[dict, str]],
    *,
    char_cap: int = PRE_VERIFY_FAILURES_CHAR_CAP,
) -> str:
    """Render the 'avoid these known-bad diff shapes' block, HARD char-capped.

    Each row → a compact line naming the failed compliance axes (the C1-C4
    keys whose value is false in ``pre_verify_axes``) plus the verifier's
    rationale. The assembled block is HARD-truncated at ``char_cap`` with a
    loud truncation marker (never advisory) so the prepended memory cannot push
    prompt cost past ``PRE_VERIFY_MAX_BUDGET_USD``.

    Returns ``""`` for empty input so the caller omits the block cleanly (no
    empty-header noise).
    """
    if not rows:
        return ""

    lines: list[str] = []
    for axes, rationale in rows:
        # Constrained to the four compliance axes: the payload also carries the
        # prose-only-add passenger, and a false verdict there is NOT a failed
        # compliance axis — rendering it would tell the generator it failed an
        # axis that does not exist.
        failed_axes = sorted(
            k for k, v in axes.items() if v is False and k in COMPLIANCE_AXIS_KEYS
        )
        axes_text = ", ".join(failed_axes) if failed_axes else "unspecified-axis"
        # Converged on the shared sanitizer: this site already flattened by hand,
        # and a second definition is how one sink drifts out of step with another.
        rationale_text = flatten_log_field(rationale, default="(no rationale recorded)")
        lines.append(f"- failed axes [{axes_text}]: {rationale_text}")

    block = "\n".join(lines)
    if len(block) > char_cap:
        marker = f"\n[TRUNCATED: avoid-pattern memory capped at {char_cap} chars]"
        block = block[: char_cap - len(marker)] + marker
    return block


def _get_added_text(diff: str) -> str:
    """The lines a patch ADDED, sanitized and capped; a placeholder when it added none."""
    added = [line[1:].strip() for kind, line in _get_diff_line_kinds(diff) if kind == "added"]
    added_text = " / ".join(text for text in added if text)
    if not added_text:
        return "(no added lines recorded)"
    return _neutralize_field(added_text, cap=LANDED_HISTORY_ENTRY_CHAR_CAP)


def _render_landed_history_block(
    rows: list[tuple[str, str]],
    *,
    char_cap: int = LANDED_HISTORY_CHAR_CAP,
) -> str:
    """Render the 'already landed for this agent' block, HARD char-capped.

    Each row → its pattern label plus the lines the patch ADDED; those lines are
    what now sits in the body, and the context lines around them are already
    visible in the whole-file excerpt further down the prompt. Model-authored
    patch text re-entering a prompt is an LLM trust boundary, so every field goes
    through the shared ``_neutralize_field`` sanitizer (LLM01).

    Returns ``""`` for empty input so the caller omits the block cleanly.
    """
    if not rows:
        return ""

    lines = [f"- [{_neutralize_field(label)}] {_get_added_text(diff)}" for label, diff in rows]

    block = "\n".join(lines)
    if len(block) > char_cap:
        marker = f"\n[TRUNCATED: landed-history memory capped at {char_cap} chars]"
        block = block[: char_cap - len(marker)] + marker
    return block
