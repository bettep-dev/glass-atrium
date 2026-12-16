"""The daemon cycle's record types: an intake pattern, a generated proposal, a pre-verify verdict and
the report row that joins them, with the classification and approval-tier literals and the empty
proposal a skipped generation stands for.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on
an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal


Classification = Literal["body-auto", "frontmatter-dryrun", "reject"]


# 2-tier approval (auto/safety). 'safety' fires only on irreversible/external
# effects per core-security.md "High-impact actions"; quality issues are
# auto-rejected (the impl-retry absorbs the recoverable subset upstream).

ApprovalTier = Literal["auto", "safety", ""]


@dataclass(frozen=True)
class Pattern:
    """One intake row from core.learning_log (status='identified', intake tier band)."""

    date: str
    label: str
    frequency: str  # raw text — may be "23", "≥40", "10/16", "9141" etc.
    agent: str
    status: str
    tier: str
    raw_line: str
    # core.learning_log id (0 = synthetic, e.g. FU-3 regen). Lifecycle transitions
    # key on id — renamed rows keep a legacy signature suffix (…|nodejs-dev with
    # agent='dev-node'), so a "label|agent" reconstruction silently misses them.
    row_id: int = 0
    metric_key: str | None = None  # one of the helper's METRIC_KEYS; None = keyless row

    @property
    def freq_int(self) -> int:
        """Best-effort numeric frequency for sorting (returns 0 on failure)."""
        match = re.search(r"\d+", self.frequency)
        return int(match.group(0)) if match else 0


@dataclass(frozen=True)
class PatchProposal:
    """Haiku output describing a proposed edit to a single agent .md file."""

    target_file: str            # absolute path
    rationale: str              # 1-2 sentence reason from Haiku
    proposed_diff: str          # unified-diff text (best-effort)
    touched_frontmatter: bool   # classification hint
    estimated_added_lines: int  # for body-auto threshold
    raw_response: str           # full Haiku stdout (truncated for storage)
    # '-' line count from the FULL diff, symmetric with estimated_added_lines.
    # proposed_diff is no longer truncated -- it is either byte-identical to that
    # full diff or EMPTY, because a diff past STORED_DIFF_CHAR_LIMIT is refused
    # rather than stored. Re-deriving the count from it would therefore report 0
    # for exactly the refused rows, erasing the size of what was refused from the
    # subtraction ratchet the count is measured by.
    estimated_removed_lines: int = 0
    # Parse-path indicator (observability honesty):
    #   'strict'  — both RATIONALE/DIFF markers parsed via canonical regex
    #   'fuzzy'   — recovered via case-insensitive / unanchored fallback regex
    #               (NOT silent — caller records this as ok:fuzzy-parsed)
    #   'failed'  — both strict + fuzzy missed → JSONL parse-failure log emitted
    #   'skipped' — generation bypassed (skip_haiku / file missing / timeout /
    #               non-zero exit without quota signal)
    #   'quota-limit' — claude CLI hit an EXTERNAL rate / usage / quota ceiling
    #               (returncode != 0 with a quota-specific stderr/stdout pattern).
    #               Surfaces as haiku_status='skipped:quota-limit'.
    #   'budget-too-low' — LOCAL --max-budget-usd ceiling too low (self-inflicted
    #               config failure, NOT external quota). Split out so a budget bug
    #               never masquerades as an external quota signal. Surfaces as
    #               haiku_status='skipped:budget-too-low'.
    #   'transient-overload' — TRANSIENT infra blip (Overloaded / HTTP 529 /
    #               connection reset / timeout) whose bounded retries
    #               (MAX_TRANSIENT_RETRIES) were exhausted. Distinct from generic
    #               'skipped' so an infra blip is told apart from a genuinely
    #               empty/parse-failed output. Surfaces as haiku_status='skipped:transient'.
    #   'escalated' — LEGACY tag, no longer produced (escalated_timeout carries
    #               the fact now); the derivation switch still maps it so a
    #               persisted or out-of-tree shape keeps its status.
    parse_mode: str = "skipped"
    # Whether the call that produced this proposal ran at HAIKU_ESCALATED_TIMEOUT_SEC.
    # ORTHOGONAL to parse_mode: escalation is a timing fact, the parse path is a
    # parsing fact, and one enum cannot carry both without destroying the other.
    # Default-off — only the two clean-parse return sites in _run_haiku_with_retry
    # set it, so every other producer stays zero-touch.
    escalated_timeout: bool = False
    # Structured failure discriminator (Loud-Fail instrumentation) — set on ANY
    # Haiku failure boundary from the classify_failure_rationale taxonomy so the
    # in-cycle class cannot diverge from the persisted-history classifier (FIX #2
    # SoT). Empty when no failure was captured (happy path). The remaining fields
    # carry the per-call evidence the raw_response[:400] collapse used to destroy.
    failure_class: str = ""
    failure_returncode: int | None = None     # subprocess returncode (None on timeout)
    failure_signal: str = ""                  # decoded signal name when rc<0 (e.g. SIGKILL)
    failure_duration_ms: int | None = None    # wall-clock call duration
    failure_attempt: int | None = None        # 0-based transient-retry attempt index
    failure_probe_result: str = ""            # bounded fail-open reachability verdict
    failure_log_path: str = ""                # per-call untruncated stderr+stdout sink
    # Wall-clock duration of a SUCCESSFUL generation call, in ms.
    # Distinct field, never failure_duration_ms — that one documents failure evidence.
    # Makes budget tightness (slow but under timeout) measurable with no failure row.
    generation_duration_ms: int | None = None


@dataclass(frozen=True)
class PreVerifyResult:
    """4-axis verification verdict for a patch.

    Axes:
        C1: compliance-matrix — Tier 1/2/3 loading policy not subverted.
        C2: GLOBAL_RULES — ALL-scope rules, as delivered in the prompt
                           excerpt, not violated.
        C3: scope-* — target agent's scope-file rules not violated.
        C4: self-consistency — patch does not contradict a rule the target
                               agent file already states.

    `passed` is True iff ALL 4 axes pass.

    `axes` is a per-axis bool dict — keys are exactly {"C1","C2","C3","C4"}.

    `status` is the verifier health: 'ok' (LLM responded with parseable verdict)
    | 'skipped:<reason>' (skipped before LLM call) | 'error:<short>' (LLM call
    failed; conservative fallback applied → passed=False).
    """

    passed: bool
    rationale: str
    axes: dict[str, bool]
    status: str
    latency_ms: int


@dataclass
class PatchResult:
    """One row in the cycle report — combines pattern + proposal + classification + pre-verify."""

    pattern_label: str
    pattern_agent: str
    pattern_frequency: str
    target_file: str
    classification: Classification
    rationale: str
    proposed_diff: str
    # 'ok' | 'skipped:<reason>' | 'error:<short>'; updater-origin rows add
    # 'verified:<gate>' for a gate that ran without a model call.
    haiku_status: str
    # Accurate '+' line count from the FULL diff. proposed_diff is stored whole or
    # not at all (a diff past STORED_DIFF_CHAR_LIMIT is refused, stored empty), so
    # re-deriving the count from it reports 0 for every refused row → carry the
    # proposal's count instead. Default 0 keeps historical rows / partial
    # constructions backward-compatible.
    estimated_added_lines: int = 0
    # Symmetric '-' count, same full-diff provenance as estimated_added_lines.
    estimated_removed_lines: int = 0
    error: str = ""
    # Pre-verify outcome — None when not run (patch was reject/frontmatter-dryrun,
    # or pre-verify itself was skipped).
    pre_verify_passed: bool | None = None
    pre_verify_status: str = ""  # mirrors PreVerifyResult.status
    pre_verify_rationale: str = ""
    # The four compliance axes (C1-C4) when pre-verify ran, PLUS the
    # PROSE_ONLY_ADD_AXIS_KEY passenger when the proposal carried a diff. The
    # passenger is a detection verdict, not a compliance axis — the four-axis
    # contract is unchanged for every C* key, and the failed-axis renderer is
    # constrained to COMPLIANCE_AXIS_KEYS so the passenger never renders as a
    # failed axis. Composed by _compose_pre_verify_axes (both paths, including
    # the no-pre-verify one).
    pre_verify_axes: dict[str, bool] = field(default_factory=dict)
    pre_verify_latency_ms: int = 0
    # Routing hints consumed by _pg_push_autoagent_cycle.py — empty string
    # when pre-verify did not run, "auto" when verified, "user" when not.
    approval_tier: str = ""
    status: str = ""
    # Proposal-row labels — run_cycle sets only promotion_tier (the 'mention'
    # floor); the other two stay at their defaults.
    #   confidence_observed: no producer → None, stored NULL.
    #   project_key: resolve_project_key().key (12 hex) for project isolation.
    #   promotion_tier: mention/candidate/proposal/instruction-edit/skill-candidate.
    confidence_observed: float | None = None
    project_key: str = ""
    promotion_tier: str = ""
    # Structured Haiku-failure evidence mirrored from the proposal (Loud-Fail
    # instrumentation). Empty/None on the happy path; carries the discriminator +
    # per-call evidence into the cycle report JSON so a failure is diagnosable
    # without re-running. failure_class follows the classify_failure_rationale
    # taxonomy (single SoT shared with the persisted-history de-conflation).
    failure_class: str = ""
    failure_returncode: int | None = None
    failure_signal: str = ""
    failure_duration_ms: int | None = None
    failure_attempt: int | None = None
    failure_probe_result: str = ""
    failure_log_path: str = ""
    # Redacted head of the proposal's raw_response — a bounded, credential-scrubbed
    # window of the failure stream carried into the cycle report JSON so a failure
    # (notably auth/401) is diagnosable from the row alone. Empty on the happy path.
    # MUST stay redacted (redact_secrets) — a 401 stream may echo a token.
    failure_raw_head: str = ""
    # Mirror of the proposal's successful-call duration (None on every failure path).
    generation_duration_ms: int | None = None
    # core.learning_log id of the lead pattern (None = synthetic); the discharge link.
    learning_pattern_id: int | None = None
    # GENERATOR_INPUT_VERSION as build_patch_result stamps it; None on a row built elsewhere.
    generator_input_version: str | None = None
    # bound candidate's pre-registration body — plain dicts only (asdict: NamedTuple → array)
    # written by the push with the proposal, one transaction
    preregistration_payload: dict | None = None


def _get_skipped_proposal(target_file: Path, rationale: str) -> PatchProposal:
    """An empty proposal no generator call authored."""
    return PatchProposal(
        target_file=str(target_file),
        rationale=rationale,
        proposed_diff="",
        touched_frontmatter=False,
        estimated_added_lines=0,
        raw_response="",
        parse_mode="skipped",
    )
