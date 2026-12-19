"""The generator prompt's memory blocks: an agent's recent failed pre-verify verdicts, the
edits it already landed and the proposals it already trialled with their measured effect, each
rendered under a hard character cap, and the sanitizer every free-text field passes through on
its way into a prompt. The query that reads the trialled proposals is text here; the read
itself is in proposal_reads.py.

Split out of daemon_cycle.py, which re-exports the names it or a test reads there. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from types import SimpleNamespace

from daemon_cycle_parts.diff_text import _get_diff_line_kinds
from daemon_cycle_parts.haiku_text import flatten_log_field
from daemon_cycle_parts.pre_verify_text import COMPLIANCE_AXIS_KEYS
from daemon_cycle_parts.trial_records import PriorAttempt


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


# Trialled proposals + their ledger effect; a landed one renders here, not in landed history
# Same HARD cap discipline as the landed-history block
PRIOR_ATTEMPTS = SimpleNamespace(
    CHAR_CAP=4000,
    LIMIT=5,
    # binds the look event, the pre-registration event, the agent, then the limit
    SQL=(
        "SELECT pr.id, pr.pattern_label, pr.status::text, pr.proposed_diff, "
        "(SELECT l.payload FROM core.autoagent_trial_ledger l "
        "WHERE l.event = %s AND l.trial_key = t.trial_key ORDER BY l.id DESC LIMIT 1), "
        "(SELECT d.payload FROM core.autoagent_trial_ledger d "
        "WHERE d.dedupe_key = t.trial_key || ':decision') "
        "FROM core.autoagent_trial_ledger t JOIN core.autoagent_proposals pr "
        "ON pr.id = (t.payload->>'proposal_id')::bigint "
        "WHERE t.event = %s AND pr.target_agent = %s "
        "ORDER BY t.id DESC LIMIT %s"
    ),
    # the only look and decision fields the effect text renders, in order; a dot = a nested key
    EFFECT_FIELDS=(
        "reason",
        "look",
        "fraction",
        "z",
        "boundary",
        "arms.control.events",
        "arms.control.units",
        "arms.treatment.events",
        "arms.treatment.units",
    ),
)


def _get_prior_attempts_block(attempts: list[PriorAttempt]) -> str:
    """Feedback half: what this agent already trialled; "" when it trialled nothing."""
    attempts_body = _render_prior_attempts_block(attempts)
    return (
        "prior trial attempts for this agent, with their measured effect from the trial "
        "ledger (an entry marked LANDED is already in the body — build on it, never "
        "re-propose it; an entry marked NOT LANDED was trialled and did not land — never "
        "re-propose it unchanged):\n" + attempts_body + "\n"
        if attempts_body
        else ""
    )


def _render_prior_attempts_block(
    attempts: list[PriorAttempt],
    *,
    char_cap: int = PRIOR_ATTEMPTS.CHAR_CAP,
) -> str:
    """Render the 'already trialled for this agent' block, HARD char-capped.

    Each attempt → its label, its LANDED marker or status, its measured effect and
    the lines its patch ADDED. Ledger and patch text re-enter a prompt, so every field
    goes through ``_neutralize_field`` (LLM01). ``""`` for empty input.
    """
    if not attempts:
        return ""
    lines: list[str] = []
    for attempt in attempts:
        # status is the proposal_status enum's text, a closed set
        marker = "LANDED" if attempt.status == "applied" else f"NOT LANDED (status {attempt.status})"
        lines.append(
            f"- [{_neutralize_field(attempt.label)}] {marker} · effect: "
            f"{_get_effect_text(attempt)} · added: {_get_added_text(attempt.diff)}"
        )
    block = "\n".join(lines)
    if len(block) > char_cap:
        marker = f"\n[TRUNCATED: prior-attempts memory capped at {char_cap} chars]"
        block = block[: char_cap - len(marker)] + marker
    return block


def _get_effect_text(attempt: PriorAttempt) -> str:
    """The decision when one is recorded — its kind, then its fields — else the latest look,
    else none reached."""
    if attempt.decision is not None:
        kind = next(iter(attempt.decision), "")
        lead, fields = "decision: ", [kind, *_get_effect_fields(attempt.decision.get(kind))]
    elif attempt.look is not None:
        lead, fields = "latest look: ", _get_effect_fields(attempt.look)
    else:
        return "no look reached"
    return _neutralize_field(lead + ", ".join(fields), cap=LANDED_HISTORY_ENTRY_CHAR_CAP)


def _get_effect_fields(row: object) -> list[str]:
    """``key=value`` for each of PRIOR_ATTEMPTS.EFFECT_FIELDS the row holds as a scalar, in
    that order; no other key on the row is rendered."""
    fields: list[str] = []
    for name in PRIOR_ATTEMPTS.EFFECT_FIELDS:
        value = row
        for key in name.split("."):
            if not isinstance(value, dict) or key not in value:
                break
            value = value[key]
        else:
            if not isinstance(value, (dict, list)):
                fields.append(f"{name}={value}")
    return fields
