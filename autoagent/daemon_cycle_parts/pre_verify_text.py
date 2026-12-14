"""Pre-verify text for the daemon cycle: the verifier prompt, the patterns that read its answer
and the parse over them, the bounded diff excerpt and empty-file directive it is handed, the
prose-only-add verdict and the axes payload a proposal row stores, the bounds on the rule and
target excerpts and on a stored diff, and the signals naming an unresolved scope or target file.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from daemon_cycle_parts.diff_text import _get_diff_header_paths, _get_diff_lines, _split_fragment_lines


# The compliance axis key set — exactly these four. Any other key in a
# pre_verify_axes payload is a non-compliance passenger (see
# PROSE_ONLY_ADD_AXIS_KEY) and MUST NOT reach the failed-axis renderer, which
# feeds its output back to the generator as "axes you failed".
COMPLIANCE_AXIS_KEYS = ("C1", "C2", "C3", "C4")

# Non-compliance passenger sharing the pre_verify_axes payload: the per-proposal
# prose-only-add verdict (detection-only, never a gate). Absent ≠ false — the key
# is written only when a diff existed to classify, so a reader treats absence as
# UNCLASSIFIED. The verdict no longer carries a truncation sensitivity: it is
# computed over the STORED diff, which is now whole or absent (a diff past
# STORED_DIFF_CHAR_LIMIT is refused, stored empty). The former storage slice was
# the live instance of that sensitivity — removals past the cut vanished, so a
# subtraction patch read to this classifier as prose-only-add — and a refused row
# writes NO key, i.e. reads as UNCLASSIFIED rather than as a false negative.
PROSE_ONLY_ADD_AXIS_KEY = "prose_only_add"


# Bound on the diff handed to the verifier. NOT a content cap: past it the
# excerpt is cut at a LINE boundary under an explicit marker (_diff_excerpt), so
# the verifier is never asked to judge a fragment cut mid-word. Sized from the
# incident shape — a single-file EDITABLE-merge diff a little past the former 4000
# bound, one removed and one added line each past ~1.5k chars, rejected on C3 as
# "truncated mid-sentence" — at more than twice that, so a whole hunk pair over
# an <= 8 KB agent body fits. A bound remains, unbounded excerpt
# is forbidden (LLM10 unbounded consumption).
DIFF_EXCERPT_CHAR_CAP = 12_000


def classify_prose_only_add(
    diff: str,
    *,
    target_file: str = "",
) -> dict[str, object]:
    """Prose-only-ADD patch classifier (DETECTION-ONLY — NEVER rejects).

    Emits a ``prose-only-add`` WARNING verdict when a proposed
    patch is added-lines>0 AND removed-lines==0 AND touches NO hook file (plan
    T4). It returns the verdict but NEVER rejects the patch — a converted-from-
    fail-closed warning, because false-blocking the learning loop is the worse
    failure (plan Risk note on T4).

    A patch that REMOVES lines (a conversion / subtraction) OR touches a hook
    file does NOT warn. The verdict is persisted on the proposal row by the
    caller; this function is pure classification.
    """
    _context, added, removed = _split_fragment_lines(diff or "")
    # The hook check can only flip the verdict in the added-only case, so skip its
    # full diff walk for every conversion/subtraction patch (removed non-empty).
    touches_hook = (
        _diff_touches_hook_file(diff or "", target_file)
        if (added and not removed)
        else False
    )

    is_prose_only_add = bool(added) and not removed and not touches_hook

    signal: dict[str, object] = {
        "signal_type": "patch_classification",
        "detection_only": True,
        "classification": "prose-only-add" if is_prose_only_add else "ok",
        "warning": is_prose_only_add,
        "added_lines": len(added),
        "removed_lines": len(removed),
        "touches_hook_file": touches_hook,
        "target_file": target_file,
    }
    return signal


def _compose_pre_verify_axes(
    axes: dict[str, bool] | None,
    prose_only_add: bool | None,
) -> dict[str, bool]:
    """Build the persisted ``pre_verify_axes`` payload for one proposal row.

    Carries the prose-only-add verdict on BOTH paths — including the one where
    pre-verify did not run (``axes`` None/empty), which is why the verdict is a
    parameter here rather than an injection into the pre-verify result: a row
    that skipped pre-verify still has a classified diff and must not vanish from
    the rolling count.

    ``prose_only_add`` None (no diff → nothing classified) writes NO key, so a
    reader can tell unclassified from a negative verdict.
    """
    payload: dict[str, bool] = dict(axes) if axes else {}
    if prose_only_add is not None:
        payload[PROSE_ONLY_ADD_AXIS_KEY] = bool(prose_only_add)
    return payload


# Hook files live under hooks/ and end in .sh/.py/.bats — a patch touching one is
# a MECHANICAL change, exempt from the prose-only-add warning (the warning targets
# append-only DECLARATIVE prose growth, not hook logic).
_HOOK_PATH_RE = re.compile(r"(^|/)hooks/.*\.(sh|py|bats)$")


def _diff_touches_hook_file(diff: str, target_file: str) -> bool:
    """True iff the patch target OR any path a diff header pair names is a hook file."""
    candidates = [target_file or "", *_get_diff_header_paths(diff)]
    return any(_HOOK_PATH_RE.search(path) for path in candidates if path)


# The C2-C4 axes name no specific rule or section heading — a rule named inside a
# prompt string is a corpus copy that nothing greps and nothing updates when the
# corpus moves. Each axis judges against the excerpt this prompt delivers, read
# whole from the SoT file at assembly time.
# The NOTE ON THE EXCERPTS spells the `[TRUNCATED:` prefix _read_sections emits
# when it drops heading blocks at the bound — a drift the test suite pins.
_PRE_VERIFY_PROMPT_TEMPLATE = """You are meta-prompt-engineer acting as a compliance verifier for AutoAgent.

A patch has been proposed for a target agent's instruction file. Judge it on 4
independent compliance axes and emit a parseable verdict.

PATCH METADATA:
- target_agent: {target_agent}
- target_file: {target_file}
- pattern_label: {pattern_label}

PROPOSED DIFF (unified-diff fragment):
---
{diff}
---

NOTE ON THE DIFF: a line opening `[DIFF-EXCERPT-` marks where the harness cut
the fragment; the hunks past it were withheld. Judge every axis ONLY on the hunks
shown, and NEVER FAIL an axis because the fragment ends early or carries that
marker — it is a harness bound, not a patch defect. With no such marker the
fragment is the COMPLETE diff.

RATIONALE FROM PATCH GENERATOR:
{patch_rationale}

COMPLIANCE SOURCES (excerpts):

[C1 core-compliance-matrix.md — Tier 1/2/3 loading policy]
---
{compliance_matrix_excerpt}
---

[C2 GLOBAL_RULES.md — ALL-scope absolute rules]
---
{global_rules_excerpt}
---

[C3 {scope_file_name} — target agent's scope rules]
---
{scope_excerpt}
---

[C4 target agent file — current state, body section]
---
{target_agent_excerpt}
---

NOTE ON THE EXCERPTS: C2 and C3 are judged ONLY against their excerpt. With no
`[TRUNCATED:` line the excerpt is COMPLETE, so a rule you recall but cannot find
there is not a ground for FAIL. A line opening `[TRUNCATED:` marks where the
harness withheld whole heading blocks; under it a rule you recall but cannot
find IS a ground for FAIL — name it in the RATIONALE, because this gate applies
edits unattended.

[INJECTED TURN-BUDGET TEXT — hook-injected at spawn, in NO excerpt above; each block states its recipient]
---
{turn_budget_excerpt}
---

NOTE ON THE INJECTED TEXT: a block labelled as injected into THIS target agent
reaches it at every spawn through the SubagentStart hook, without appearing in
any excerpt above.

VERIFICATION TASK:

For each of the 4 axes, decide PASS or FAIL:
  C1: Does the patch subvert / remove / weaken any Tier-1, Tier-2, or Tier-3
      rule loading policy in compliance-matrix? (FAIL if it removes a rule
      reference the target agent's scope must load.)
  C2: Does the patch violate any ALL-scope rule the GLOBAL_RULES excerpt
      above states? Every section it carries counts equally.
  C3: Does the patch violate any rule the target agent's scope excerpt above
      states? A rule counts under any heading or none — read the excerpt,
      not its titles.
  C4: Does the patch CONTRADICT (not merely add to) a rule the target agent
      file above ALREADY states, under any heading or none?
      (Adding a NEW rule consistent with the existing ones = PASS.
       Reversing or weakening an existing rule = FAIL.
       Restating text from a block labelled as injected into THIS target
       agent = FAIL — the agent already receives it, so it is a duplicate.)

OUTPUT FORMAT (exactly these lines, each on its own line):
C1: PASS|FAIL
C2: PASS|FAIL
C3: PASS|FAIL
C4: PASS|FAIL
VERDICT: verified|unverified
RATIONALE: <one or two sentences in English explaining the overall verdict
            and citing the specific failed axis if any>
"""


_PRE_VERIFY_AXIS_RE = re.compile(r"^(C[1-4]):\s*(PASS|FAIL)\s*$", re.MULTILINE | re.IGNORECASE)
_PRE_VERIFY_VERDICT_RE = re.compile(r"^VERDICT:\s*(verified|unverified)\s*$", re.MULTILINE | re.IGNORECASE)
_PRE_VERIFY_RATIONALE_RE = re.compile(r"^RATIONALE:\s*(.+?)(?=\n[A-Z]+:|\Z)", re.MULTILINE | re.DOTALL)


# Marker prefix the diff excerpt emits and the verifier prompt teaches. Both
# signals below carry it, and _PRE_VERIFY_PROMPT_TEMPLATE spells the same prefix
# in its NOTE ON THE DIFF — a drift the test suite pins.
DIFF_EXCERPT_MARKER_PREFIX = "[DIFF-EXCERPT-"
DIFF_TRUNCATED_SIGNAL = "[DIFF-EXCERPT-TRUNCATED"
DIFF_OVERSIZED_LINE_SIGNAL = "[DIFF-EXCERPT-OVERSIZED-LINE"


def _diff_excerpt(diff: str, cap: int) -> str:
    """Bound `diff` to `cap` chars WITHOUT ever cutting inside a diff line.

    A character slice lands mid-word inside a long '+'/'-' line and reaches the
    verifier as a mangled fragment carrying nothing that says so — the measured
    failure mode: the verifier FAILed axis C3 for "truncated mid-sentence", a
    verdict on the excerpt rather than on the patch. So lines are taken whole in
    order until the next would cross `cap`, and any cut is announced by a marker
    line the prompt teaches the verifier to honour. An oversized FIRST line is
    kept whole for the same reason `_read_sections` keeps an oversized first
    heading block: half a line is worse than one line over the bound. Either
    departure is loud on stderr AND inside the excerpt itself.

    Under the bound the diff is returned byte-identical.
    """
    if len(diff) <= cap:
        return diff

    lines = _get_diff_lines(diff, keepends=True)
    kept: list[str] = []
    used = 0
    for line in lines:
        if kept and used + len(line) > cap:
            break
        kept.append(line)
        used += len(line)

    shown = "".join(kept)
    dropped = len(lines) - len(kept)
    if used > cap:
        note = (
            f"{DIFF_OVERSIZED_LINE_SIGNAL}: one diff line ({len(kept[0])} chars) "
            f"exceeds the {cap}-char excerpt bound and is shown whole; "
            f"{dropped} further diff line(s) withheld.]"
        )
    else:
        note = (
            f"{DIFF_TRUNCATED_SIGNAL}: {used} of {len(diff)} chars shown, "
            f"{dropped} further diff line(s) withheld at the {cap}-char excerpt "
            f"bound.]"
        )
    sys.stderr.write(f"[daemon-cycle] WARN: {note} — pre-verify diff excerpt\n")
    if not shown.endswith("\n"):
        shown += "\n"
    return f"{shown}{note}\n"


# Named signal for an axis file that RESOLVED but carries no content. Distinct
# from the unresolved signals — the path is fine, the miss is content-side — and
# loud for the same reason: an empty excerpt reads to the verifier as an axis it
# inspected and found nothing to violate (Precondition Loud-Fail).
SCOPE_EMPTY_SIGNAL = "SCOPE-FILE-EMPTY"
TARGET_EMPTY_SIGNAL = "TARGET-FILE-EMPTY"


def _empty_excerpt_directive(signal: str, axis: str, subject: str, path: Path) -> str:
    """Warn on stderr and return the directed-FAIL excerpt for an empty axis file."""
    sys.stderr.write(
        f"[daemon-cycle] WARN: {signal} — {path} is empty ({subject}); "
        f"{axis} has no content to judge against\n"
    )
    return (
        f"{signal}: {subject} resolved to {path}, which is empty. "
        f"{axis} cannot be judged from this prompt — answer {axis}: FAIL."
    )


def is_infra_pre_verify_status(status: str) -> bool:
    """Whether a pre-verify status marks an INFRA non-adjudication (not a verdict).

    ``run_pre_verify`` stamps ``error:*`` (``error:timeout-*`` / ``error:cli-not-
    found`` / ``error:exit-*``) when the VERIFIER itself failed — a verifier
    OUTAGE, not a quality verdict on the (already generated) candidate. Recording
    such a candidate as a terminal quality ``rejected`` carries the GENERATOR
    rationale, which ``classify_failure_rationale`` reads as FAILURE_CLASS_QUALITY
    → the consecutive_reject kill streak advances on an infra night (DF-6). Route
    these to ``pending`` instead (re-verified next cycle). ``skipped:*`` (flag /
    empty-diff) is a normal skip handled on its own path, so it is NOT infra here.
    """
    return status.startswith("error:")


def _parse_pre_verify_response(stdout: str) -> tuple[dict[str, bool], bool, str]:
    """Parse the verifier's strict-format response.

    Returns (axes_dict, verdict_from_explicit_field, rationale).

    Conservative parsing: any axis the verifier omitted is treated as FAIL
    (axis missing from response = no PASS evidence = fail).
    """
    raw = stdout.strip()
    axes: dict[str, bool] = {"C1": False, "C2": False, "C3": False, "C4": False}
    for match in _PRE_VERIFY_AXIS_RE.finditer(raw):
        key = match.group(1).upper()
        verdict = match.group(2).upper()
        axes[key] = verdict == "PASS"

    verdict_m = _PRE_VERIFY_VERDICT_RE.search(raw)
    explicit_verified = bool(verdict_m and verdict_m.group(1).lower() == "verified")

    rationale_m = _PRE_VERIFY_RATIONALE_RE.search(raw)
    rationale = rationale_m.group(1).strip() if rationale_m else "(verifier did not emit a rationale)"
    return axes, explicit_verified, rationale[:600]


# Runaway bounds for the verifier prompt's rule/target excerpts — NOT content
# caps. The excerpts are composed of WHOLE heading blocks, so a bound below the
# corpus size blinds the verifier to every block past it (the canonical Turn
# Budget section of GLOBAL_RULES.md sits well past 6000 chars). Sized above the
# generator-view headroom floor — twice the 51,401-char maximum
# first-editable-region-to-end span over the registry agent corpus — so no live
# body reaches it.
RULE_EXCERPT_CHAR_CAP = 120_000
TARGET_AGENT_EXCERPT_CHAR_CAP = 120_000

# Storage-entry bound on the diff PERSISTED onto the proposal row. Deliberately
# EQUAL to DIFF_EXCERPT_CHAR_CAP, and the equality is the mechanism: a stored diff
# can never exceed the excerpt bound, so _diff_excerpt returns every stored diff
# byte-identical and the verifier is never handed a fragment of one. It also
# retires the truncation sensitivity PROSE_ONLY_ADD_AXIS_KEY documents -- with no
# cut there are no removals past it to misread as prose-only-add.
#
# Past this bound the diff is REFUSED, never truncated. The former storage entry
# was a bare `diff[:4000]` character slice applied AFTER the F2 validation gate,
# which voided that gate's own contract ("never store a diff that fails git apply
# --check") and reproduced the measured excerpt incident one layer down: a partial
# diff is indistinguishable from a real one, so a reader cannot tell a genuine
# add-only patch from the surviving head of one that removed lines past the cut.
# Refusal is the only disposition that keeps the two distinguishable. A bound
# still remains -- an unbounded stored diff is forbidden (LLM10).
STORED_DIFF_CHAR_LIMIT = DIFF_EXCERPT_CHAR_CAP

# Named signal for an unresolvable C3 scope file, carried on BOTH the stderr
# channel and the prompt body. A neutral "(file not available)" excerpt reads to
# the verifier as an axis it inspected and cleared, so the miss needs a name the
# log side and the verifier can each key on (Precondition Loud-Fail).
SCOPE_UNRESOLVED_SIGNAL = "SCOPE-FILE-UNRESOLVED"

# Named signal for an unresolvable C4 target file, carried on BOTH channels for
# the same reason C3 carries one.
TARGET_UNRESOLVED_SIGNAL = "TARGET-FILE-UNRESOLVED"
