"""Haiku prompt templates and the text checks on a Haiku call's output: budget, auth and
transient-overload detection, secret redaction, log-field flattening, retry constants, the
response regexes and the fuzzy reading of a response the strict ones missed.

daemon_cycle.py re-exports every name here. Stdlib only, so it imports on
an install's python3 3.9. Nothing here reads a daemon_cycle global: a test's patch of
`daemon_cycle.X` reaches only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

import os
import re
import socket
from dataclasses import dataclass


# Bounded FAIL-OPEN reachability probe budget (LLM10 / Loud-Fail): a probe error
# must never fail or block the cycle.
HAIKU_PROBE_HOST = "api.anthropic.com"


HAIKU_PROBE_PORT = 443


HAIKU_PROBE_TIMEOUT_SEC = 2.0


_PROMPT_TEMPLATE = """You are an instruction-tuning assistant for AutoAgent.

A learning pattern has been observed and queued for user review:

PATTERN:
- date: {pattern_date}
- agent: {pattern_agent}
- label: {pattern_label}
- frequency: {pattern_freq}
{pattern_evidence}

CURRENT AGENT INSTRUCTION FILE (target for patch):
path: {agent_path}
---
{agent_excerpt}
---

YOUR TASK:
Propose a SMALL, targeted patch (≤ 5 added lines) to the BODY (after the YAML
frontmatter, i.e. after the second '---') that addresses the observed failure
pattern. The patch should add a concrete guardrail, work-rule, or pre-execution
check that prevents recurrence. DO NOT touch the frontmatter (name/description/
tools/skills/scope). The diff MUST be a pure ADD: it adds lines and removes or
rewrites none, even where the file ALREADY carries a rule addressing this
signal — a diff that removes or rewrites an existing line is refused.

Output STRICT format. The DIFF section MUST be raw unified-diff text with the
following exact headers (no ```diff fences, no ``` of any kind, no surrounding
prose). Use ONLY the bare filename as in this example:

RATIONALE: <one or two sentences explaining why this patch helps>
TOUCHES_FRONTMATTER: false
ADDED_LINES: <integer count of new lines>
DIFF:
--- a/{agent_basename}
+++ b/{agent_basename}
@@ -<line>,<count> +<line>,<count> @@
 <one or two context lines copied EXACTLY from the file above>
+<your new line(s) — '+' prefix on each>
 <one or two context lines copied EXACTLY from the file above>

Rules for the DIFF block (it is applied with `git apply`, which reads these lines verbatim):
- NO markdown fences (no ```, no ```diff). Raw lines only.
- Context lines MUST start with a single space and match the file byte-for-byte.
- New lines MUST start with '+' and NOT be wrapped in quotes.
- Place additions inside an `<!-- EDITABLE:BEGIN -->` / `<!-- EDITABLE:END -->`
  section when one exists for the topic — never edit outside editable regions.
"""


# Consolidated per-AGENT prompt — takes all of an agent's pair-passing
# signals and authors one multi-hunk unified diff. All hunks share a single
# current-file snapshot, so one `git apply` applies them atomically (no intra-run
# cascade). Output format identical to the single-pattern _PROMPT_TEMPLATE.
_CONSOLIDATED_PROMPT_TEMPLATE = """You are an instruction-tuning assistant for AutoAgent.

Multiple learning signals for ONE agent have each passed a detection window and
the confirmation window that follows it, and are queued for review. Author ONE
consolidated patch.

TARGET AGENT: {pattern_agent}

OBSERVED LEARNING SIGNALS (patterns flagged for this agent):
{signals_block}
{avoid_patterns_block}{prior_attempts_block}{landed_history_block}
CURRENT AGENT INSTRUCTION FILE (target for patch):
path: {agent_path}
---
{agent_excerpt}
---

YOUR TASK:
Propose ONE coherent patch to the BODY (after the YAML frontmatter, i.e. after
the second '---') that addresses the observed failure signals. The patch MAY
contain MULTIPLE hunks (one per distinct location/signal) — author them ALL in a
SINGLE unified diff computed against the file shown above, so every hunk applies
atomically via one `git apply`. Each hunk adds a concrete guardrail, work-rule,
or pre-execution check that prevents recurrence. DO NOT touch the frontmatter
(name/description/tools/skills/scope). Every hunk MUST be a pure ADD: it adds
lines and removes or rewrites none, even where the file ALREADY carries a rule
addressing a signal — a diff that removes or rewrites an existing line is
refused.
Keep the TOTAL added lines small (≤ 5 across all hunks).

Output STRICT format. The DIFF section MUST be raw unified-diff text with the
following exact headers (no ```diff fences, no ``` of any kind, no surrounding
prose). Use ONLY the bare filename as in this example:

RATIONALE: <one or two sentences explaining why this consolidated patch helps>
TOUCHES_FRONTMATTER: false
ADDED_LINES: <integer count of new lines across ALL hunks>
DIFF:
--- a/{agent_basename}
+++ b/{agent_basename}
@@ -<line>,<count> +<line>,<count> @@
 <one or two context lines copied EXACTLY from the file above>
+<your new line(s) — '+' prefix on each>
@@ -<line>,<count> +<line>,<count> @@
 <context line for the SECOND location, copied EXACTLY>
+<your new line(s) for the second hunk>

Rules for the DIFF block (it is applied with `git apply`, which reads these lines verbatim):
- NO markdown fences (no ```, no ```diff). Raw lines only.
- Context lines MUST start with a single space and match the file byte-for-byte.
- New lines MUST start with '+' and NOT be wrapped in quotes.
- Multiple hunks are encouraged when signals point to different sections — each
  hunk needs its own `@@ -L,N +L,N @@` header with context from THAT location.
- Place additions inside an `<!-- EDITABLE:BEGIN -->` / `<!-- EDITABLE:END -->`
  section when one exists for the topic — never edit outside editable regions.
"""


# IANA tz first components (+ legacy slash-bearing links like US/Pacific) — an
# allowlist keeps the tz-stamped reset notice detectable for ANY user timezone
# ([meta].timezone is free-form IANA), while generic "(word/word)" error text
# stays unmatched: a quota false-positive once masked a real failure, so
# precision is load-bearing here.
_IANA_TZ_REGIONS = (
    r"Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe"
    r"|Indian|Pacific|Etc|US|Canada|Mexico|Brazil|Chile"
)


# Local --max-budget-usd ceiling signal — a self-inflicted config failure,
# distinct from external quota. Split out of the quota set (the false-positive was
# the root cause of disguising it as external quota).
_BUDGET_TOO_LOW_PATTERN: re.Pattern[str] = re.compile(
    r"Exceeded\s+USD\s+budget", re.IGNORECASE
)


def _detect_budget_too_low(stderr: str, stdout: str) -> bool:
    """Return True iff the CLI tripped the LOCAL --max-budget-usd ceiling.

    Distinct from ``_detect_quota_limit`` — this is a self-inflicted local
    budget-config failure, NOT an external Anthropic quota/rate cap.
    """
    combined = (stderr or "") + "\n" + (stdout or "")
    return bool(_BUDGET_TOO_LOW_PATTERN.search(combined))


# Auth-failure detection patterns. The launchd 04:30 `claude -p` Haiku call runs
# in a non-interactive session that cannot refresh an expired Keychain OAuth
# token → returncode 1 + "API Error: 401 Invalid authentication credentials".
# This is INFRA (credential), NOT a quality reject and NOT a usage/quota cap —
# misclassifying it as quota mislabels the cost-guard chip as a "Spending guard"
# warning. The auth check runs BEFORE quota/budget so a 401 routes to
# parse_mode='auth-failure' → haiku_status='skipped:auth'.
#
# PRECISION-CONSTRAINED (auth runs before quota → an over-broad pattern would
# STEAL a genuine quota signal):
#   - NO bare "unauthorized" token — it matches the quota string
#     "unauthorized region blocked by rate-limit" (which must still → quota).
#   - 403 ONLY anchored as "API Error: 403" / "HTTP 403" — a bare \b403\b would
#     match path tokens like /v1/403-foo.
# The "401 The socket connection was closed unexpectedly" variant is caught ONLY
# when the CLI prefixes it with "API Error: 401" (the realistic shape). A BARE
# "401 The socket..." string (no prefix) falls through to the generic non-zero
# branch — acceptable: no misclassification, no quota theft. A bare \b401\b is
# deliberately NOT added (it would match path/version tokens).
_HAIKU_AUTH_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"Invalid\s+authentication\s+credentials", re.IGNORECASE),
    re.compile(r"Failed\s+to\s+authenticate", re.IGNORECASE),
    re.compile(r"API\s+Error:\s*401", re.IGNORECASE),
    re.compile(r"HTTP\s*401", re.IGNORECASE),
    re.compile(r"API\s+Error:\s*403", re.IGNORECASE),
    re.compile(r"HTTP\s*403", re.IGNORECASE),
)


def _detect_auth_failure(stderr: str, stdout: str) -> bool:
    """Return True iff the CLI output exhibits an AUTH/credential signature.

    Searches concatenated (stderr + stdout) for 401/403 credential-failure
    signals (expired non-interactive OAuth token). Distinct from
    ``_detect_quota_limit`` (external usage cap) and ``_detect_budget_too_low``
    (local config). PRECISION-CONSTRAINED so the quota string "unauthorized
    region blocked by rate-limit" never matches here (it must still → quota).
    """
    combined = (stderr or "") + "\n" + (stdout or "")
    return any(pat.search(combined) for pat in _HAIKU_AUTH_PATTERNS)


# Credential/token-shaped substrings that MUST be scrubbed before a failure
# stream head is persisted into the cycle report row. A 401 error stream can echo
# the rejected token; the serialized row is a stored, broadly-read artifact (PG +
# monitor dashboard), so it MUST NOT carry a live-looking credential.
_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"sk-ant-[A-Za-z0-9_\-]{10,}"),         # Anthropic API key
    re.compile(r"sk-[A-Za-z0-9]{20,}"),                # generic sk- key
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{12,}", re.IGNORECASE),  # bearer token
    re.compile(r"eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+"),  # JWT
)


_SECRET_PLACEHOLDER = "[REDACTED]"


def redact_secrets(text: str) -> str:
    """Scrub credential/token-shaped substrings from a failure stream head.

    Security (LLM02 / core-security Secret Management): the failure_raw_head field
    is persisted into the cycle report JSON + PG, which the monitor dashboard
    reads. A 401 stream may echo the rejected token, so credential-shaped
    substrings are replaced with a placeholder before storage. Bounded, pure, no
    side effects.
    """
    if not text:
        return ""
    scrubbed = text
    for pat in _SECRET_PATTERNS:
        scrubbed = pat.sub(_SECRET_PLACEHOLDER, scrubbed)
    return scrubbed


# C0, DEL and C1: an escape sequence redraws a terminal line without a line terminator
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def flatten_log_field(value: object, *, default: str = "") -> str:
    """Collapse one interpolated value into a single line of a log record.

    Security (LLM05 Improper Output Handling): the pre-verify status, axis keys
    and rationale are LLM-authored — the rationale is parsed with ``re.DOTALL``
    and is routinely multi-line — yet they are interpolated into one-line stderr
    records an operator reads as update-log entries. An embedded line terminator
    ends the record early and starts a fresh one that reads as a genuine entry,
    so a rejection can forge an acceptance. Treat every interpolated field as
    untrusted DATA, not as text being formatted.

    ``str.split()`` with no argument splits on every ``str.isspace()`` character,
    so one definition covers \\n, \\r, \\t, U+0085 NEL, U+2028 LINE SEPARATOR and
    U+2029 — the set a log file, a terminal, an editor and a JS-based viewer may
    each break on. Every other control character (ESC, NUL, DEL, C1) becomes a
    space first, so an escape sequence cannot redraw the record. Printable content
    is preserved in full (whitespace runs collapse to a single space) and nothing
    is truncated, so a multi-line rationale arrives as ONE legible record instead
    of several forgeable ones.

    Bounded, pure, no side effects. Scope limit, stated so it is not assumed
    wider: this guarantees one record per event. It does NOT address field
    confusion WITHIN a record — a rationale may still contain the text
    ``status=`` — which is tolerable while these records are read by humans and
    parsed by nothing.
    """
    # `value or ""` would fold a falsy non-None value (0, False) into the default,
    # dropping content the docstring above promises to preserve.
    raw = "" if value is None else str(value)
    text = " ".join(_CONTROL_CHAR_RE.sub(" ", raw).split())
    return text or default


# Transient-infra detection patterns. A non-zero CLI exit (or a timeout) whose
# output exhibits a TRANSIENT signature — Overloaded / HTTP 529 / connection reset
# / temporary unavailability — is an ephemeral infra blip (the fixed 04:30 run
# coincides with a backend overload window). Unlike quota / budget-too-low (which
# are FUTILE to retry — the cap is real), a transient failure is recoverable by a
# short bounded backoff retry → parse_mode='transient-overload' on exhaustion →
# haiku_status='skipped:transient'. The transient check MUST run BEFORE
# budget-too-low / quota so those keep their no-retry short-circuit (re-calling a
# real cap is wasted spend, LLM10). Compiled module-level → no per-call recompile.
_TRANSIENT_OVERLOAD_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"overloaded_error", re.IGNORECASE),
    re.compile(r"Overloaded", re.IGNORECASE),
    re.compile(r"API\s+Error:\s*529", re.IGNORECASE),
    re.compile(r"(?<!\d)529(?!\d)"),
    re.compile(r"(?<!\d)503(?!\d)"),
    re.compile(r"service\s+unavailable", re.IGNORECASE),
    re.compile(r"temporarily\s+unavailable", re.IGNORECASE),
    re.compile(r"fetch\s+failed", re.IGNORECASE),
    re.compile(r"request\s+(?:timed\s+out|timeout)", re.IGNORECASE),
    re.compile(r"ECONNRESET", re.IGNORECASE),
    re.compile(r"connection\s+reset", re.IGNORECASE),
    re.compile(r"network\s+error", re.IGNORECASE),
)


def _detect_transient_overload(stderr: str, stdout: str) -> bool:
    """Return True iff the CLI output exhibits a TRANSIENT infra signature.

    Searches concatenated (stderr + stdout) for ephemeral backend-overload /
    network-blip signals (Overloaded, HTTP 529/503, connection reset, fetch
    failed, request timeout). Distinct from ``_detect_quota_limit`` /
    ``_detect_budget_too_low`` — those are real caps (no retry), this class is
    recoverable by a short bounded backoff retry.
    """
    combined = (stderr or "") + "\n" + (stdout or "")
    return any(pat.search(combined) for pat in _TRANSIENT_OVERLOAD_PATTERNS)


# Bounded transient-overload retry budget (LLM10 unbounded-consumption guard).
# MAX = 2 retries → 3 attempts total. Each retry re-invokes _invoke_haiku_cli,
# which re-passes --max-budget-usd so per-call USD spend stays CLI-bounded; the
# retry count itself is bounded here. Exponential backoff base (seconds) + jitter
# ceiling spread the retries off the synchronized 04:30 overload window.
MAX_TRANSIENT_RETRIES = 2


_TRANSIENT_BACKOFF_BASE_SEC = 2.0


_TRANSIENT_BACKOFF_JITTER_SEC = 1.0


# Timeout-class backoff — FLAT (constant + jitter), not the exponential ladder.
# A timeout already burned HAIKU_TIMEOUT_SEC → a 2s wait retries into the stall.
# Flat over exponential: doubling the 2nd wait buys no extra stall clearance.
# Band 30-60s; env-overridable (a chronically slower backend wants the top).
# Orthogonal to the escalated retry bound — the wait clears the stall, the bound
# sizes the call.
_TRANSIENT_TIMEOUT_BACKOFF_SEC = float(
    os.environ.get("AUTOAGENT_TRANSIENT_TIMEOUT_BACKOFF_SEC", "45.0") or "45.0"
)


# Parse-failure retry suffix, appended to the unchanged base prompt
# Header tokens = the `_parse_haiku_response` strict-regex contract
_HAIKU_STRICT_RETRY_SUFFIX = """

CRITICAL — STRICT FORMAT REQUIRED (retry attempt):
Your previous response did not include the required `RATIONALE:` and `DIFF:`
header markers. Output MUST start with these exact tokens on their own lines,
no preamble, no markdown, no commentary:

RATIONALE: <one paragraph — single line — explaining why this patch helps>
TOUCHES_FRONTMATTER: false
ADDED_LINES: <integer>
DIFF:
<unified-diff text — raw lines, no fences>

Failure to emit these EXACT headers will cause the patch to be auto-rejected.
"""


def _probe_anthropic_reachable() -> str:
    """Bounded FAIL-OPEN DNS/TCP reachability probe to the Anthropic API host.

    LLM10 / Loud-Fail: this is diagnostic instrumentation only — it MUST NEVER
    raise, fail, or block the cycle. A probe error is itself a captured datum
    ('probe-error'), not a fault. Bounded to HAIKU_PROBE_TIMEOUT_SEC (~2s) so a
    network stall cannot stretch the failure boundary.

    Returns one of: 'reachable' | 'unreachable' | 'probe-error'. DNS/TCP only —
    no TLS handshake, no HTTP request (the goal is "could we reach the host",
    distinguishing a network outage from an API-side failure).
    """
    try:
        with socket.create_connection(
            (HAIKU_PROBE_HOST, HAIKU_PROBE_PORT), timeout=HAIKU_PROBE_TIMEOUT_SEC
        ):
            return "reachable"
    except (OSError, socket.timeout):
        # Network unreachable / DNS failure / connection refused / timeout — a
        # genuine "host not reachable" verdict (still fail-open, never raises).
        return "unreachable"
    except Exception:  # noqa: BLE001 — fail-open: a probe must never break the cycle
        return "probe-error"


@dataclass(frozen=True)
class HaikuFailureEvidence:
    """Structured per-call Haiku-failure evidence (Loud-Fail instrumentation).

    The six failure_* fields are spread explicitly onto the PatchProposal in
    _build_failure_proposal so the discriminator + per-call evidence survive
    in-process and into the cycle report JSON. failure_class is supplied
    separately by the caller (the classify_failure_rationale taxonomy — the
    single SoT).
    """

    failure_returncode: int | None
    failure_signal: str
    failure_duration_ms: int | None
    failure_attempt: int | None
    failure_probe_result: str
    failure_log_path: str


_HAIKU_RATIONALE_RE = re.compile(r"^RATIONALE:\s*(.+)$", re.MULTILINE)


_HAIKU_TOUCHES_RE = re.compile(r"^TOUCHES_FRONTMATTER:\s*(\S+)", re.MULTILINE)


_HAIKU_DIFF_RE = re.compile(r"^DIFF:\s*\n(.+)\Z", re.MULTILINE | re.DOTALL)


# Fuzzy fallback regex — case-insensitive + tolerant of partial markers.
# Triggered ONLY when strict regex misses; result tagged parse_mode='fuzzy'
# (explicit status — NO silent coerce).
#   - Rationale fuzzy: first paragraph after `rationale[:\s]+` until \n\n or DIFF/end
#   - DIFF fuzzy: prefer `diff:\s*\n` anchor; fall back to first --- a/ ... +++ b/
#     block (raw unified-diff hunk emitted without DIFF: header)
_HAIKU_RATIONALE_FUZZY_RE = re.compile(
    r"rationale[:\s]+(.+?)(?=\n\s*\n|\n\s*diff[:\s]|\Z)",
    re.IGNORECASE | re.DOTALL,
)


_HAIKU_DIFF_FUZZY_HEADER_RE = re.compile(
    r"diff[:\s]*\n(.+?)\Z",
    re.IGNORECASE | re.DOTALL,
)


_HAIKU_DIFF_FUZZY_ANCHOR_RE = re.compile(
    r"(^---\s+a/.+?\Z)",
    re.MULTILINE | re.DOTALL,
)


def _try_fuzzy_parse(raw: str) -> tuple[str | None, str | None]:
    """Fuzzy fallback for RATIONALE / DIFF extraction.

    Returns (rationale, raw_diff) where each element is None when the fuzzy
    regex also missed. Callers MUST set parse_mode='fuzzy' when ANY non-None
    value is returned — explicit status, no silent coerce.
    """
    rationale_m = _HAIKU_RATIONALE_FUZZY_RE.search(raw)
    rationale = rationale_m.group(1).strip()[:400] if rationale_m else None

    # Try DIFF: header anchor first (any case); fall back to bare --- a/ block.
    diff_m = _HAIKU_DIFF_FUZZY_HEADER_RE.search(raw)
    if diff_m:
        raw_diff: str | None = diff_m.group(1).strip()
    else:
        anchor_m = _HAIKU_DIFF_FUZZY_ANCHOR_RE.search(raw)
        raw_diff = anchor_m.group(1).strip() if anchor_m else None

    return rationale, raw_diff
