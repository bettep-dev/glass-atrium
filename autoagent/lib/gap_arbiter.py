"""Model judgment over one contested gap of an agent instruction file (D1).

Assembles the D1.5 prompt from the three gap anchors with numbered lines,
invokes the model through the daemon cycle's own CLI helper, parses the strict
two-part answer, and asserts the selection against the five line-provenance
clauses of D1.4 — plus the duplicate guard those clauses imply and the place
clause for layout lines — before the resolved lines are handed back. Every
failure class terminates at the local run with a named row.

The module declares no model id and no per-call budget: both are imported from
the daemon config loader, as is the config path the per-run call ceiling is read
from.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from itertools import takewhile
from pathlib import Path

# The daemon cycle lives one directory up and pins the hooks dir itself, so this
# insert is the only path setup either import needs.
_AUTOAGENT_DIR = str(Path(__file__).resolve().parent.parent)
if _AUTOAGENT_DIR not in sys.path:
    sys.path.insert(0, _AUTOAGENT_DIR)

import daemon_cycle  # noqa: E402 — sys.path insert immediately above
from daemon_config import (  # noqa: E402 — reached via the daemon cycle's hooks-dir pin
    WORKER_MAX_BUDGET_USD,
    WORKER_MODEL,
    CONFIG_PATH,
)

CHOICE_LOCAL = "LOCAL"
CHOICE_RELEASE = "RELEASE"
CHOICE_INTERLEAVE = "INTERLEAVE"
CHOICES = (CHOICE_LOCAL, CHOICE_RELEASE, CHOICE_INTERLEAVE)

SOURCE_LOCAL = "L"
SOURCE_RELEASE = "R"

FAILURE_TIMEOUT = "timeout"
FAILURE_UNAVAILABLE = "model-unavailable"
FAILURE_BUDGET = "budget-exceeded"
FAILURE_RUN_CEILING = "run-ceiling-exceeded"
FAILURE_UNPARSEABLE = "unparseable-answer"
FAILURE_ASSERTION = "assertion-failed"

CLAUSE_RESOLVABLE = "resolvable"
CLAUSE_NO_REPETITION = "no-repetition"
CLAUSE_MONOTONE = "monotone"
CLAUSE_NO_DROP_OF_NOVEL = "no-drop-of-novel"
CLAUSE_NO_STALE = "no-stale"
CLAUSE_NO_DUPLICATE = "no-duplicate"
CLAUSE_NO_DROP_OF_LAYOUT = "no-drop-of-layout"

# Per-run call ceiling. Read from the daemon config loader's own path so no
# second configuration surface appears; the literal is the absent-key floor,
# mirroring the loader's per-key fallback policy.
RUN_CEILING_KEY = "arbiter_max_calls_per_run"
_RUN_CEILING_FALLBACK = 24

# The run-wide call counter's path, named by the process that owns the run. One
# update spawns one plan process per body, so a tally living only in a process
# bounds that body alone; the file is what makes the ceiling the RUN's. Absent
# (a unit test, a direct plan) → the in-process tally, which is the same number
# for a run of one body.
COUNTER_ENV = "GA_ARBITER_RUN_COUNTER"


def get_run_ceiling(path: Path | None = None) -> int:
    """Echo the per-run arbiter call ceiling the daemon config file names."""
    config_path = path if path is not None else CONFIG_PATH
    try:
        raw = json.loads(Path(config_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _RUN_CEILING_FALLBACK
    if not isinstance(raw, dict):
        return _RUN_CEILING_FALLBACK
    value = raw.get(RUN_CEILING_KEY)
    # bool is an int subclass, so `true` would otherwise read as a ceiling of 1.
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return _RUN_CEILING_FALLBACK
    return value


def get_counter_path() -> Path | None:
    """Echo the run-wide counter file the environment names, or None."""
    raw = os.environ.get(COUNTER_ENV, "")
    return Path(raw) if raw else None


@dataclass(frozen=True)
class GapRequest:
    """One contested gap plus the read-only context the model judges it in."""

    agent: str
    region_index: int
    region_count: int
    region_context: str
    base_lines: tuple[str, ...]
    local_lines: tuple[str, ...]
    release_lines: tuple[str, ...]


@dataclass(frozen=True)
class LineRef:
    """One anchor line named by source letter and 1-based ordinal."""

    source: str
    ordinal: int


@dataclass(frozen=True)
class Answer:
    """The model's parsed answer. ``refs`` is empty for a whole-side choice."""

    choice: str
    refs: tuple[LineRef, ...]
    rationale: str


@dataclass(frozen=True)
class Decision:
    """What the gap resolves to, and why, whether or not a model answered.

    ``refs`` carries the interleave selection so a recording caller can persist
    the decision as references rather than as text — ``lines`` is text, and text
    written to a record is text a later reader could take for an author's.
    """

    lines: tuple[str, ...]
    choice: str | None
    rationale: str
    failure_class: str | None
    clause: str | None
    discarded_novel: int
    rejected_stale: int
    row: str
    refs: tuple[LineRef, ...] = ()


@dataclass
class RunState:
    """Per-run call accounting. One instance spans every gap of one process, and
    the counter file — when the run names one — spans every process of one run."""

    ceiling: int = field(default_factory=get_run_ceiling)
    calls: int = 0
    ceiling_reported: bool = False
    counter_path: Path | None = field(default_factory=get_counter_path)

    def get_spent(self) -> int:
        """Calls the run has already spent — the shared file when one is named."""
        if self.counter_path is None:
            return self.calls
        try:
            return int(self.counter_path.read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            # A first gap finds no file, which is zero spent; an unreadable or
            # garbled one is reported and falls back to this process's own tally.
            if self.counter_path.exists():
                sys.stderr.write(
                    f"[arbiter] counter-unreadable path={self.counter_path}\n"
                )
            return self.calls

    def spend_call(self) -> None:
        """Charge one call to this process and to the run-wide counter."""
        spent = self.get_spent()
        self.calls += 1
        if self.counter_path is None:
            return
        try:
            self.counter_path.write_text(f"{spent + 1}\n", encoding="utf-8")
        except OSError as exc:
            # Loud: a counter that stops advancing silently restores the per-process
            # ceiling this file exists to replace.
            sys.stderr.write(
                f"[arbiter] counter-write-failed path={self.counter_path} {exc!r}\n"
            )


# -- prompt assembly (D1.5) --------------------------------------------------


_PROMPT = """You are resolving one contested passage in an agent instruction file during a software update.

Two independent editors changed the SAME passage since a common ancestor. One is the released vendor text. The other is a locally accumulated edit that exists in no other copy. Your job is to decide what that passage should say now.

AGENT: {agent}
REGION: editable region {region_index} of {region_count}

COMMON ANCESTOR — what the passage said before either editor touched it. Each line is numbered B1, B2, … :
---
{base_numbered}
---

LOCAL — the live text, locally accumulated. Each line is numbered L1, L2, … :
---
{local_numbered}
---

RELEASE — the vendor text shipped by this update. Each line is numbered R1, R2, … :
---
{release_numbered}
---

SURROUNDING CONTEXT (read-only, not editable here):
---
{region_context}
---

Decide which of these three outcomes gives the better instruction file:

LOCAL — the local text supersedes: the release text is a weaker restatement of it, or says nothing the local text does not already say better.
RELEASE — the release text supersedes: it corrects, generalises or replaces the local text.
INTERLEAVE — the two edits are INDEPENDENT and both must survive. You then list the exact lines to keep, in the order they should appear, by their L and R numbers.

Choose INTERLEAVE whenever the two edits address different things and merely landed next to each other. That case is common, and discarding one of them is the failure this step exists to prevent. Do NOT choose INTERLEAVE where the two say the same thing twice, or where one contradicts the other — choose the side that should win instead.

When you choose INTERLEAVE, every L line and every R line that holds text and whose text does NOT also appear in the COMMON ANCESTOR must be in your list. Text lines that DO also appear in the COMMON ANCESTOR are stale and must NOT be listed. A text line that appears on BOTH sides is listed once, from either side. Never list the same numbered line twice, and keep each source's own lines in their original relative order.

Layout lines are counted by their place, not by their text, so it does not matter whether the COMMON ANCESTOR or the other side has the same line. A layout line is a blank line, a horizontal rule, or a code fence with at most one word after it. The layout lines that stand directly before or after a listed text line on its own side must stand directly before or after it in your list too, under their own numbers or as identical lines of the other side. So when each side adds a paragraph after a blank line, list both blank lines. Every listed text line must also stand inside a code block, or outside one, as it does on its own side, and so must the text after this passage. Never list a line of one side between the fences of the other side's block, and leave a code fence out only when every block still opens and closes without it.

Do NOT evaluate rule compliance, safety, or whether either text is permitted. A separate compliance verifier owns that question and runs after you. Judge only which wording produces the better instruction file.

Do NOT write new text. Your answer names lines that already exist; it does not author.

OUTPUT STRICT FORMAT (no preamble, no markdown fences, exactly these lines):
CHOICE: LOCAL|RELEASE|INTERLEAVE
LINES: <omit this line unless CHOICE is INTERLEAVE; otherwise a comma-separated list such as L1, R2>
RATIONALE: <one or two sentences in English naming what decided it>"""

_STRICT_RETRY_SUFFIX = (
    "\n\nYour previous answer did not match the output format. Emit ONLY the "
    "CHOICE, LINES and RATIONALE lines above, with no preamble, no explanation "
    "and no markdown fences."
)


def build_numbered(prefix: str, lines: tuple[str, ...]) -> str:
    """Number one anchor's run so the answer can reference it instead of quoting it."""
    if not lines:
        return "(empty)"
    return "\n".join(f"{prefix}{i}: {line}" for i, line in enumerate(lines, start=1))


def build_prompt(request: GapRequest) -> str:
    """Assemble the D1.5 prompt for one contested gap."""
    return _PROMPT.format(
        agent=request.agent,
        region_index=request.region_index,
        region_count=request.region_count,
        base_numbered=build_numbered("B", request.base_lines),
        local_numbered=build_numbered("L", request.local_lines),
        release_numbered=build_numbered("R", request.release_lines),
        region_context=request.region_context,
    )


# -- strict answer contract (A3) ---------------------------------------------


_CHOICE_RE = re.compile(r"^CHOICE: (LOCAL|RELEASE|INTERLEAVE)$")
_LINES_RE = re.compile(r"^LINES: (.+)$")
_RATIONALE_RE = re.compile(r"^RATIONALE: (.+)$")
_REF_RE = re.compile(r"^([LR])([0-9]+)$")


def parse_answer(text: str) -> Answer | None:
    """Parse the strict answer grid, or None for every malformed shape.

    None is the sole rejection channel: no shape falls through to a default
    choice, because a silently defaulted answer is indistinguishable from a
    judged one downstream.
    """
    lines = text.strip().splitlines()
    if not lines:
        return None
    choice_match = _CHOICE_RE.match(lines[0].rstrip())
    if choice_match is None:
        return None
    choice = choice_match.group(1)

    rest = [line.rstrip() for line in lines[1:]]
    refs: tuple[LineRef, ...] = ()
    if rest and rest[0].startswith("LINES: "):
        lines_match = _LINES_RE.match(rest[0])
        if lines_match is None:
            return None
        parsed = _parse_refs(lines_match.group(1))
        if parsed is None:
            return None
        refs = parsed
        rest = rest[1:]

    if (choice == CHOICE_INTERLEAVE) != bool(refs):
        return None
    if len(rest) != 1:
        return None
    rationale_match = _RATIONALE_RE.match(rest[0])
    if rationale_match is None:
        return None
    return Answer(choice=choice, refs=refs, rationale=rationale_match.group(1).strip())


def _parse_refs(payload: str) -> tuple[LineRef, ...] | None:
    """Parse a comma-separated reference list, or None if any member is malformed."""
    tokens = [token.strip() for token in payload.split(",")]
    if not tokens or any(not token for token in tokens):
        return None
    refs: list[LineRef] = []
    for token in tokens:
        match = _REF_RE.match(token)
        if match is None:
            return None
        refs.append(LineRef(source=match.group(1), ordinal=int(match.group(2))))
    return tuple(refs)


# -- line-provenance assertion (A4) ------------------------------------------


def find_clause_failure(request: GapRequest, answer: Answer) -> str | None:
    """Name the first provenance clause the answer breaks, or None if it holds.

    A whole-side choice carries no references and so breaks no clause: its run
    identity is guaranteed by construction, since the resolved run is read from
    the anchor rather than from the answer.
    """
    if answer.choice != CHOICE_INTERLEAVE:
        return None

    runs = {SOURCE_LOCAL: request.local_lines, SOURCE_RELEASE: request.release_lines}
    for ref in answer.refs:
        run = runs.get(ref.source)
        if run is None or not 1 <= ref.ordinal <= len(run):
            return CLAUSE_RESOLVABLE

    seen: set[tuple[str, int]] = set()
    for ref in answer.refs:
        key = (ref.source, ref.ordinal)
        if key in seen:
            return CLAUSE_NO_REPETITION
        seen.add(key)

    for source in runs:
        ordinals = [ref.ordinal for ref in answer.refs if ref.source == source]
        if ordinals != sorted(ordinals):
            return CLAUSE_MONOTONE

    base = set(request.base_lines)
    # The keep clauses read the text lines by VALUE, not by position. A text line
    # both editors added exists at a position in each run, so a positional reading
    # of "kept" makes the two shapes wrong in opposite directions: listing it once
    # reads as a DROP of the copy left unnamed, and listing it from both runs — the
    # shape that reading forces — emits it twice into the candidate. Required count
    # per value is the largest count any single run holds, so a line genuinely
    # repeated within a run still has to be kept as often as it occurs, and a line
    # kept more often than that is the duplicate the no-duplicate clause rejects.
    required: dict[str, int] = {}
    for run in runs.values():
        for line in run:
            if line in base or is_layout_line(line):
                continue
            required[line] = max(required.get(line, 0), run.count(line))
    resolved = build_gap_lines(request, answer)
    kept = Counter(line for line in resolved if not is_layout_line(line))
    for line, count in required.items():
        if kept.get(line, 0) < count:
            return CLAUSE_NO_DROP_OF_NOVEL

    if not base.isdisjoint(kept):
        return CLAUSE_NO_STALE

    # After the stale clause, so a stale reference is named as stale rather than as
    # a surplus copy: a base-present line is required zero times, and every clause
    # here reports the first thing wrong with the answer rather than the worst.
    for line, count in kept.items():
        if count > required.get(line, 0):
            return CLAUSE_NO_DUPLICATE

    if _has_dropped_layout(runs, answer.refs, resolved) or _has_crossed_fence(
        runs, request.base_lines, answer.refs, resolved
    ):
        return CLAUSE_NO_DROP_OF_LAYOUT
    return None


# Info words after a fence are text once there is more than one of them, so such a
# fence stays under the text clauses. A table's rule row stays there too: rows both
# sides add to one table need that row once.
_LAYOUT_LINE_RE = re.compile(
    r"(?:([-*_])(?:\s*\1){2,}|(?:`{3,}|~{3,})\s*[A-Za-z0-9_+#.-]*)?"
)
_FENCE_RE = re.compile(r"\s*(?:`{3,}[^`]*$|~{3,})")


def is_layout_line(line: str) -> bool:
    """Whether a line only lays out: blank, a horizontal rule, or a code fence."""
    return _LAYOUT_LINE_RE.fullmatch(line.strip()) is not None


def _has_dropped_layout(
    runs: dict[str, tuple[str, ...]],
    refs: tuple[LineRef, ...],
    resolved: tuple[str, ...],
) -> bool:
    """Whether a kept text line lost the layout beside it.

    Both sides repeat layout lines as a matter of course, so their text says
    nothing about a copy too many or too few; their place beside a text line does.
    An equal line of the other side fills the place as well as the side's own.
    """
    for place, ref in enumerate(refs):
        if is_layout_line(resolved[place]):
            continue
        for step in (-1, 1):
            own = _get_layout_beside(runs[ref.source], ref.ordinal - 1, step)
            if _get_layout_beside(resolved, place, step)[: len(own)] != own:
                return True
    return False


def _get_layout_beside(lines: tuple[str, ...], index: int, step: int) -> list[str]:
    """The layout lines next to one line, nearest first: before (-1) or after (1)."""
    beside = lines[index + 1 :] if step > 0 else lines[:index][::-1]
    return list(takewhile(is_layout_line, beside))


def _has_crossed_fence(
    runs: dict[str, tuple[str, ...]],
    base: tuple[str, ...],
    refs: tuple[LineRef, ...],
    resolved: tuple[str, ...],
) -> bool:
    """Whether a kept text line, or the text after the gap, moved into or out of code.

    An opening and a closing fence can be the same text, so the fence beside a line
    does not say which of the two it is; the number of fences ahead of it does.
    """
    for place, ref in enumerate(refs):
        ahead = runs[ref.source][: ref.ordinal - 1]
        if not is_layout_line(resolved[place]) and (
            _has_open_fence(ahead) != _has_open_fence(resolved[:place])
        ):
            return True
    local, release = map(_has_open_fence, runs.values())
    # Sides that disagree → the one that left the ancestor's state, as in the merge.
    after = local if local == release else not _has_open_fence(base)
    return _has_open_fence(resolved) != after


def _has_open_fence(lines: tuple[str, ...]) -> bool:
    """Whether these lines leave a code block open, counted from their first line."""
    return sum(_FENCE_RE.match(line) is not None for line in lines) % 2 == 1


def build_gap_lines(request: GapRequest, answer: Answer) -> tuple[str, ...]:
    """Resolve the answer to anchor lines. The answer carries no text of its own."""
    if answer.choice == CHOICE_LOCAL:
        return request.local_lines
    if answer.choice == CHOICE_RELEASE:
        return request.release_lines
    runs = {SOURCE_LOCAL: request.local_lines, SOURCE_RELEASE: request.release_lines}
    return tuple(runs[ref.source][ref.ordinal - 1] for ref in answer.refs)


def count_discarded_novel(request: GapRequest, choice: str) -> int:
    """Count the novel lines a whole-side choice throws away — the D1.4 residual."""
    if choice == CHOICE_LOCAL:
        discarded = request.release_lines
    elif choice == CHOICE_RELEASE:
        discarded = request.local_lines
    else:
        return 0
    base = set(request.base_lines)
    return sum(1 for line in discarded if line not in base)


def count_rejected_stale(request: GapRequest) -> int:
    """Count the base-present text lines the stale clause keeps out of an interleave."""
    base = set(request.base_lines)
    both = request.local_lines + request.release_lines
    return sum(1 for line in both if line in base and not is_layout_line(line))


# -- failure ladder and loud rows (A5) ---------------------------------------


def build_row(
    request: GapRequest,
    failure_class: str,
    detail: str,
    *,
    clause: str | None = None,
) -> str:
    """Build the named row a terminal failure writes.

    ``detail`` is whatever the class itself makes the operator want next — the
    ceiling for an over-ceiling run, the binary for an unreachable one, the model
    id for a judged answer — so the key names the slot rather than any one value.
    """
    row = (
        f"[arbiter] {failure_class} agent={request.agent} "
        f"region={request.region_index}/{request.region_count} detail={detail}"
    )
    return f"{row} clause={clause}" if clause else row


def _build_local_decision(
    request: GapRequest,
    failure_class: str,
    detail: str,
    *,
    clause: str | None = None,
    row: str | None = None,
) -> Decision:
    return Decision(
        lines=request.local_lines,
        choice=None,
        rationale="",
        failure_class=failure_class,
        clause=clause,
        discarded_novel=0,
        rejected_stale=0,
        row=build_row(request, failure_class, detail, clause=clause) if row is None else row,
    )


def get_decision(
    request: GapRequest,
    *,
    run_state: RunState,
    claude_bin: str = daemon_cycle.CLAUDE_BIN,
    timeout_sec: int = daemon_cycle.HAIKU_TIMEOUT_SEC,
    escalated_timeout_sec: int = daemon_cycle.HAIKU_ESCALATED_TIMEOUT_SEC,
) -> Decision:
    """Judge one contested gap, or land on the local run with a named row.

    Retries split by failure class: a timeout takes one attempt at the escalated
    ceiling, an unparseable answer takes one strict-format retry, and the four
    remaining classes take none because each is a real cap or a contract breach
    rather than a transient.
    """
    if run_state.get_spent() >= run_state.ceiling:
        # An ENTRY check: a gap admitted on the last slot still takes its retry,
        # so a run overshoots the ceiling by at most that one further call per
        # process. Every subsequent gap of an over-ceiling run takes the ladder,
        # but only the first of THIS process writes a row.
        ceiling = str(run_state.ceiling)
        row = (
            "" if run_state.ceiling_reported
            else build_row(request, FAILURE_RUN_CEILING, ceiling)
        )
        run_state.ceiling_reported = True
        return _build_local_decision(request, FAILURE_RUN_CEILING, ceiling, row=row)

    prompt = build_prompt(request)
    completed, early_exit = _invoke(prompt, claude_bin, timeout_sec, run_state)

    if early_exit is not None and _is_timeout(early_exit):
        completed, early_exit = _invoke(
            prompt, claude_bin, escalated_timeout_sec, run_state
        )
        if early_exit is not None and _is_timeout(early_exit):
            return _build_local_decision(
                request, FAILURE_TIMEOUT, f"{escalated_timeout_sec}s"
            )
    if early_exit is not None:
        return _build_local_decision(request, FAILURE_UNAVAILABLE, claude_bin)
    assert completed is not None
    if completed.returncode != 0:
        # A CLI that RAN and exited NON-ZERO classifies here; unavailable is the
        # early exit above, which is a missing binary. A quota refusal does NOT
        # necessarily reach here: an exhausted CLI can exit ZERO with refusal prose
        # in stdout, which parses to no answer and takes the unparseable ladder
        # below after its strict retry. Both land loudly and keep local — the class
        # differs, the outcome does not.
        return _build_local_decision(request, FAILURE_BUDGET, WORKER_MAX_BUDGET_USD)

    answer = parse_answer(completed.stdout)
    if answer is None:
        completed, early_exit = _invoke(
            prompt + _STRICT_RETRY_SUFFIX, claude_bin, timeout_sec, run_state
        )
        if early_exit is not None or completed is None or completed.returncode != 0:
            return _build_local_decision(request, FAILURE_UNPARSEABLE, "1 strict retry")
        answer = parse_answer(completed.stdout)
        if answer is None:
            return _build_local_decision(request, FAILURE_UNPARSEABLE, "1 strict retry")

    clause = find_clause_failure(request, answer)
    if clause is not None:
        return _build_local_decision(
            request, FAILURE_ASSERTION, "line-provenance clauses", clause=clause
        )

    return Decision(
        lines=build_gap_lines(request, answer),
        choice=answer.choice,
        rationale=answer.rationale,
        failure_class=None,
        clause=None,
        discarded_novel=count_discarded_novel(request, answer.choice),
        rejected_stale=(
            count_rejected_stale(request) if answer.choice == CHOICE_INTERLEAVE else 0
        ),
        row=build_row(request, f"resolved:{answer.choice}", WORKER_MODEL),
        refs=answer.refs,
    )


def _invoke(prompt: str, claude_bin: str, timeout_sec: int, run_state: RunState):
    """Spend one call through the daemon's own CLI helper, which carries the model and cap.

    Echoes the helper's completed process and its early-exit proposal; the call
    duration it returns third is dropped, since the failure rows this module
    writes name a class rather than a timing.
    """
    run_state.spend_call()
    completed, early_exit, _ = daemon_cycle._invoke_haiku_cli(
        prompt=prompt, claude_bin=claude_bin, timeout_sec=timeout_sec
    )
    return completed, early_exit


def _is_timeout(early_exit) -> bool:
    """Discriminate the helper's timeout early-exit from its missing-binary one."""
    return early_exit.rationale.startswith(daemon_cycle.HAIKU_TIMEOUT_RATIONALE_PREFIX)
