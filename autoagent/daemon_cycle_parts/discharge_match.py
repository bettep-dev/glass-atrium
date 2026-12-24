"""Pure matching behind the applied-proposal discharge and the parked-pattern apply guard: the
agent-alias keys, which stored pattern rows a proposal's label covers, the cause tokens for a
proposal that matched no intake row, and the stage's report record. No PG read and no
status write lives here.

daemon_cycle.py re-exports the names it or a test reads there. Stdlib and sibling parts only,
so it imports on an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's
patch of `daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import NamedTuple

from daemon_cycle_parts.pattern_labels import _covers_pattern_label


ROSTER = SimpleNamespace(
    # canonical roster stems carry this prefix (agents/glass-atrium-<bare>.md)
    STEM_PREFIX="glass-atrium-",
    # opening literal the monitor's dormant-reason bucket matches (improvement/suppression-causes.ts)
    MISMATCH_REASON="roster-mismatch",
)


def _get_roster_alias(agent: str, roster: frozenset[str]) -> str | None:
    """Roster stem the bare/prefixed alias `agent` resolves to, or None.

    Accumulated learning_log rows carry the same logical agent in bare form
    ('dev-shell') while the live roster stem is the prefixed form
    ('glass-atrium-dev-shell') — and vice versa on a bare-stem checkout.
    Alias-trying both directions lets the caller rewrite Pattern.agent to the
    REAL stem so downstream target_file resolution (agents/<stem>.md) hits the
    file; no hit in either direction → None (caller keeps the loud-fail path).
    """
    prefixed = ROSTER.STEM_PREFIX + agent
    if prefixed in roster:
        return prefixed
    if agent.startswith(ROSTER.STEM_PREFIX):
        bare = agent[len(ROSTER.STEM_PREFIX):]
        if bare in roster:
            return bare
    return None


# Terminal learning_log statuses — the set _LEARNING_LOG_DISCHARGE_SQL's guard excludes.
PATTERN_TERMINAL_STATUSES = frozenset({"applied", "rejected"})


def _build_row_status_text(rows: list[dict]) -> str:
    """`5120:rejected, 7:applied` — lockstep with daemon-apply.sh's verdict heredoc copy."""
    return ", ".join(f"{row['id']}:{row.get('status')}" for row in rows)


# _get_uncovered_cause tokens — read by the parked guard + the writer's verdict-cause set;
# INTAKE_MISS is also the discharge stage's stranded-link event.
DISCHARGE_EVENT_READ_FAILED = "discharge-read-failed"
DISCHARGE_EVENT_UNRESOLVED = "discharge-unresolved"
DISCHARGE_EVENT_COVERED_TERMINAL = "discharge-covered-terminal"
DISCHARGE_EVENT_INTAKE_MISS = "discharge-intake-miss"

class DischargeReport(NamedTuple):
    """Outcome of one discharge stage — an outage is never an empty result.

    The first four row lists hold learning_log ids; `unlinked` and
    `outside_intake` hold the proposal ids skipped for that cause.
    """

    outage: bool
    would_discharge: list[int]
    discharged: list[int]
    failed: list[int]
    unlinked: list[int]
    outside_intake: list[int]


def _canon_agent_key(agent: str) -> str:
    """Bare-stem key for an agent alias.

    Accumulated learning_log rows carry the bare stem ('dev-shell') while a
    proposal carries the prefixed one — the same bare↔prefixed alias resolution
    _get_roster_alias performs, minus the roster read. Narrowing on the raw
    string instead would silently drop the legacy bare-form rows.
    """
    stem = (agent or "").strip()
    if stem.startswith(ROSTER.STEM_PREFIX):
        return stem[len(ROSTER.STEM_PREFIX):]
    return stem


def _index_rows_by_agent(rows: list[dict]) -> dict[str, list[dict]]:
    """Single keying site for both indexes — a key drift silently matches nothing."""
    index: dict[str, list[dict]] = {}
    for row in rows:
        index.setdefault(_canon_agent_key(row.get("agent") or ""), []).append(row)
    return index


def find_covered_pattern_rows(
    proposal_label: str,
    agent: str,
    rows_by_agent: dict[str, list[dict]],
) -> list[int]:
    """Row ids of `agent`'s stored pattern rows that `proposal_label` covers.

    Reuses the shipped _covers_pattern_label matcher by name — the matcher
    already handles both the legacy numeric form and the consolidated
    multi-signal form, and already canonicalizes a display-remapped constituent
    back to its stored signature core.

    Resolution is PER-AGENT, which is what absorbs the forked legacy signature
    core: each agent's label was generated from that agent's own rows, so needle
    and haystack are always on the same side of the fork. Cross-fork containment
    is false in both directions by design — the shared matcher is NOT loosened
    to bridge it, because its three other consumers all terminalize on a match.

    Each stored row is asked whether the label covers it; the label itself is never
    parsed, so a constituent's nested parentheses need no reading. A shape the matcher
    cannot resolve yields an empty list, never a guess.
    """
    covered: list[int] = []
    for row in rows_by_agent.get(_canon_agent_key(agent), ()):
        signature = row.get("pattern_signature") or ""
        # signature = "<label>|<agent>" (aggregator UPSERT contract).
        if _covers_pattern_label(signature.rsplit("|", 1)[0], proposal_label):
            covered.append(row["id"])
    return covered


def _get_uncovered_cause(
    label: str,
    agent: str,
    coverage_by_agent: dict[str, list[dict]] | None,
) -> tuple[str, list[dict]]:
    """Cause token for a proposal that matched no intake row, plus the rows it covers.

    Terminal-only coverage is the expected aftermath of a pattern parked before
    its proposal applied; a non-terminal covering row means the intake read lost it.
    """
    if coverage_by_agent is None:
        return DISCHARGE_EVENT_READ_FAILED, []
    covered_ids = set(find_covered_pattern_rows(label, agent, coverage_by_agent))
    covering = [
        row
        for row in coverage_by_agent.get(_canon_agent_key(agent), ())
        if row["id"] in covered_ids
    ]
    if not covering:
        return DISCHARGE_EVENT_UNRESOLVED, []
    if all(row.get("status") in PATTERN_TERMINAL_STATUSES for row in covering):
        return DISCHARGE_EVENT_COVERED_TERMINAL, covering
    return DISCHARGE_EVENT_INTAKE_MISS, covering


def find_parked_proposals(
    triples: list[dict],
    coverage_by_agent: dict[str, list[dict]],
) -> list[dict]:
    """Selected proposals whose covered pattern rows are all terminal, with those rows.

    Parked = _get_uncovered_cause yields its covered-terminal cause: an empty covered
    set or any non-terminal covered row applies as before.
    """
    parked: list[dict] = []
    for triple in triples:
        proposal_id = int(triple["proposal_id"])
        cause, covering = _get_uncovered_cause(
            triple.get("pattern_label") or "",
            triple.get("pattern_agent") or "",
            coverage_by_agent,
        )
        if cause != DISCHARGE_EVENT_COVERED_TERMINAL:
            continue
        rows = [{"id": row["id"], "status": row["status"]} for row in covering]
        parked.append({"proposal_id": proposal_id, "rows": rows})
    return parked
