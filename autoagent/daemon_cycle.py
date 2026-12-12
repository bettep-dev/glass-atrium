"""AutoAgent daemon — proposal generation, classification, and pre-verify core logic.

Responsibilities:
    Generate: For each user-pending pattern in PG core.learning_log, sample related
        outcome records and ask Haiku to draft a concrete patch proposal for the
        target agent's `~/.claude/agents/<agent>.md` body.
    Classify: Sort each proposal into one of:
            - 'body-auto'           — small body-only edit (auto-apply candidate)
            - 'frontmatter-dryrun'  — touches identity fields (skills/tools/...)
            - 'reject'              — out-of-scope / unsafe / conflicting
    Pre-verify:
        Check body-auto patches against 4 axes (compliance-matrix /
        GLOBAL_RULES / scope-* / target self-consistency). Verified patches
        keep `body-auto` for auto-apply; unverified patches downgrade to a
        user-pending state that the PG emit layer routes to monitor.

This module ONLY generates and classifies. Application (write+commit) is a
downstream stage.

The bash entry point (daemon-cycle.sh) wires CLI args, then delegates everything
below to the `run_cycle()` function.

No third-party dependencies — stdlib only (subprocess, json, pathlib,
dataclasses, typing). Python 3.12+ idioms.
"""

from __future__ import annotations

import contextlib
import difflib
import errno
import fcntl
import hashlib
import io
import json
import math
import os
import random
import re
import signal
import socket
import stat
import statistics
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass, field, replace
from datetime import date, datetime, timedelta, timezone
from enum import IntEnum
from fractions import Fraction
from itertools import groupby, starmap, takewhile
from pathlib import Path, PurePosixPath
from types import MappingProxyType, SimpleNamespace
from typing import TYPE_CHECKING, Literal, NamedTuple, Optional, TypeVar

# -- Constants --------------------------------------------------------------

HOME = Path(os.environ.get("HOME", str(Path.home())))
# Legacy MD learning log — NOT the intake. Pattern intake reads PG
# core.learning_log (the aggregator's UPSERT target — see
# read_user_pending_patterns); the file stays on disk untouched and the
# constant survives only for run_cycle/--log-path call compatibility.
# Intentionally kept LEGACY (~/.claude): learning-log.md was NOT part of the
# Tier-A data migration (only the data/learning/ DIR moved), and the daemon
# neither reads nor writes it — repointing would strand a stray empty file.
DEFAULT_LEARNING_LOG = HOME / ".claude" / "data" / "learning-log.md"
# agents/ is the harness agent farm, not a migrated data store — stays legacy.
DEFAULT_AGENTS_DIR = HOME / ".claude" / "agents"
# DEFAULT_REPORTS_DIR derives from the ga_paths seam — defined below, AFTER the
# hooks-dir sys.path insert that makes ga_paths importable.

# PG read source — _pg_learning_dualwrite is the single helper SoT (same import
# path + fallback policy as learning-aggregator.py). Missing psycopg →
# HAS_PG_OUTCOME_READ=False → outcome-signal reads return empty (cold start);
# pattern intake has NO file fallback (PG is the intake SoT — a stale MD read
# would regenerate proposals from fossil signals) → 0 patterns + loud WARN.
_PG_HOOKS_DIR = HOME / ".claude" / "hooks"
# Repo-relative hooks dir resolved from THIS file's own location — lets
# daemon_config (+ _pg_learning_dualwrite) self-locate in a CI checkout (repo at
# $GITHUB_WORKSPACE, no ~/.claude present) regardless of $HOME / install location.
# Repo-relative is inserted last so it lands FIRST (priority); the $HOME entry is
# retained as an author-install fallback. In a ~/.claude install the two paths
# coincide → the not-in-path guard dedups them (no double entry, no behavior change).
_REPO_HOOKS_DIR = Path(__file__).resolve().parent.parent / "hooks"
for _hooks_dir in (_PG_HOOKS_DIR, _REPO_HOOKS_DIR):
    if str(_hooks_dir) not in sys.path:
        sys.path.insert(0, str(_hooks_dir))
import ga_paths  # noqa: E402 — hooks dir pinned by the loop above
from claude_call_sandbox import (  # noqa: E402 — hooks dir pinned by the loop above
    SANDBOX_ARGV,
    build_child_env,
    sandbox_cwd,
)

# Pair-window and floor-verdict SoT. UNGUARDED unlike the _pg_learning_dualwrite import
# below: _outcome_signal is stdlib-only by contract (no psycopg), so it has no SystemExit
# path and writes no stderr — the silent bare-CLI-import contract holds without a
# try/except, and its functions stay defined on the psycopg-absent path.
from _outcome_signal import (  # noqa: E402 — hooks dir pinned by the loop above
    BASELINE,
    DESIGN_EFFECT_ROW_KEYS,
    GRADER_VERDICT_FAIL,
    METRIC_BUDGET_OVERAGE,
    METRIC_EMIT_FAILURE,
    METRIC_KEYS,
    METRIC_NO_SUBAGENT_STOP,
    VERDICT_PASS,
    FloorResult,
    PairWindows,
    SpawnFacts,
    Window,
    WindowCount,
    WindowStarts,
    get_floor_verdict,
    get_follow_up_counts,
    get_overran_gaps,
    get_pair_windows,
    get_redelegation_window,
    get_tasks,
    get_tool_budget,
    is_floor_half,
    is_metric_event,
    is_pending,
    is_task_overrun,
)

# Runtime data roots via the shared ga_paths seam (.glass-atrium default,
# GA_DATA_ROOT-overridable) — the SAME store learning-aggregator.py resolves
# after the .claude→.glass-atrium data migration.
DEFAULT_REPORTS_DIR = ga_paths.get_data_root() / "daemon-reports"
# Optional-dependency import degradation is CAPTURED here, NOT written to stderr
# at import time: a bare CLI import of this module (autoagent/lib/sensitive_patterns.py
# imports it purely to reach the compiled refusal patterns) MUST stay silent —
# the CliExitContract clean path asserts stderr == "". The PG helper
# itself writes a JSON `import_error` line to stderr AND re-raises on missing
# psycopg, so the redirect_stderr below swallows THAT import-time line too; it is
# scoped to this single import (stderr is restored on block exit — never globally
# silenced). The daemon re-surfaces the degradation LOUDLY at runtime instead
# (run_cycle() start + read_user_pending_patterns pattern-intake WARN), so a real
# daemon is never silently broken (shared-self-improve-hygiene Precondition Loud-Fail).
_PG_OUTCOME_IMPORT_EXC: Exception | None = None
try:
    with contextlib.redirect_stderr(io.StringIO()):
        from _pg_learning_dualwrite import (
            read_outcomes_since as _pg_read_outcomes_since,
            read_pending_learning_patterns as _pg_read_pending_patterns,
            read_coverage_learning_patterns as _pg_read_coverage_patterns,
            reject_learning_pattern as _pg_reject_learning_pattern,
            discharge_learning_pattern as _pg_discharge_learning_pattern,
            put_learning_pattern_status as _pg_put_learning_pattern_status,
            is_negative_signal_outcome as _pg_is_negative_signal_outcome,
            read_pattern_floors as _pg_read_pattern_floors,
            # the spawn read behind read_pattern_floors; the power check needs its rows
            _read_spawn_facts as _pg_read_spawn_facts,
            read_pattern_evidence as _pg_read_pattern_evidence,
            DischargeResult,
            DISCHARGE_APPLIED,
            DISCHARGE_NOT_MATCHED,
            DISCHARGE_FAILED,
            TRANSITION_FAILED,
        )
    HAS_PG_OUTCOME_READ = True
    HAS_PG_PATTERN_READ = True
except Exception as _pg_import_exc:  # noqa: BLE001 — psycopg or helper itself
    HAS_PG_OUTCOME_READ = False
    HAS_PG_PATTERN_READ = False
    _PG_OUTCOME_IMPORT_EXC = _pg_import_exc

    # Discharge vocabulary must exist even on the degraded path — the stage
    # below names these outcomes in its report, and a NameError there would
    # convert a driver-absent environment into a crash.
    class DischargeResult(NamedTuple):  # type: ignore[no-redef]
        outcome: str
        row_id: int | None

    DISCHARGE_APPLIED = "applied"
    DISCHARGE_NOT_MATCHED = "not_matched"
    DISCHARGE_FAILED = "failed"
    TRANSITION_FAILED = "failed"

    def _pg_discharge_learning_pattern(pattern_id: int, reason: str) -> DischargeResult:
        return DischargeResult(DISCHARGE_FAILED, None)

if TYPE_CHECKING:
    from _outcome_signal import PatternEvidence, TriggeringSpawn

# PG outcome lookback window — PG is the single sink, so 90 days yields enough
# history to sample 100+ rows per agent (cost: WHERE record_ts > now()-N index
# scan on agent_ts_idx).
PG_OUTCOME_LOOKBACK_DAYS = 90

# Loop events are a PG single sink (no JSONL append) — UPSERT core.autoagent_loop_events
# via direct module-import call into _pg_dual_write_daemon.py. Missing psycopg /
# helper import failure keeps the backward-compat subprocess fallback.
PG_DUAL_WRITE_HELPER = HOME / ".claude" / "scripts" / "_pg_dual_write_daemon.py"
# Helper-call timeout — subprocess-fallback path only (N/A for module-import path).
PG_HELPER_TIMEOUT_SEC = 10
# eval_result varchar(32) schema column-length limit.
EVAL_RESULT_MAX_LEN = 32

# Module import — same pattern as the _pg_learning_dualwrite peer. Missing psycopg /
# helper import failure → HAS_PG_LOOP_WRITE=False → automatic subprocess fallback.
_PG_SCRIPTS_DIR = HOME / ".claude" / "scripts"
# Repo-relative scripts dir — same self-location rationale as the hooks dir above.
# Lets _pg_dual_write_daemon resolve in a CI checkout (no ~/.claude) so the
# loop-event write path imports cleanly instead of emitting a loud degradation WARN
# to stderr — that WARN would otherwise break the silent-clean CLI exit-contract
# test (test_path_clean_exits_0_silent shells out to the helper, which imports this
# module). Repo-relative inserted last → priority; $HOME retained as fallback; the
# not-in-path guard dedups when the two coincide in a ~/.claude install.
_REPO_SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
for _scripts_dir in (_PG_SCRIPTS_DIR, _REPO_SCRIPTS_DIR):
    if str(_scripts_dir) not in sys.path:
        sys.path.insert(0, str(_scripts_dir))
# Same optional-dependency policy as the _pg_learning_dualwrite peer above: this
# helper ALSO writes a JSON `import_error` line to stderr and re-raises on missing
# psycopg, so redirect_stderr swallows that import-time line (scoped to this one
# import — stderr restored on block exit, never globally silenced). Stay SILENT at
# import time (CLI clean-path contract); surface the degradation LOUDLY at daemon
# runtime — run_cycle() start plus the emit_loop_events path=subprocess marker
# (Precondition Loud-Fail).
_PG_LOOP_IMPORT_EXC: Exception | None = None
try:
    with contextlib.redirect_stderr(io.StringIO()):
        from _pg_dual_write_daemon import (
            _connect as _pg_connect,
            PROPOSAL_STATUS_SQL as _PG_PROPOSAL_STATUS_SQL,
            write_autoagent_loop_event as _pg_write_loop_event,
            write_autoagent_corpus_audit as _pg_write_corpus_audit,
            get_proposal_status_label_state,
            write_spawn_manifest_rows as _pg_write_spawn_manifest,
            get_spawn_manifest_row_count as _pg_count_spawn_manifest,
            TRIAL_LEDGER,
            write_trial_ledger_row as _pg_write_trial_ledger_row,
            get_live_trial_key,
        )
    HAS_PG_LOOP_WRITE = True
except Exception as _pg_loop_import_exc:  # noqa: BLE001 — psycopg or helper itself
    HAS_PG_LOOP_WRITE = False
    _PG_LOOP_IMPORT_EXC = _pg_loop_import_exc

# CLI binary — overridable for tests
CLAUDE_BIN = os.environ.get("AUTOAGENT_CLAUDE_BIN", "claude")

# The headless OAuth token reaches the `claude -p` calls alone (_get_tier_call), never the
# daemon's other children (git, psql helpers, daemon-apply.sh, the ps listing): it is taken out of
# os.environ at import, so a child started with the inherited environment does not carry it.
CLAUDE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN"


def _hold_claude_oauth_token() -> str | None:
    """Remove the token from this process's environment → its value, or None when unset."""
    return os.environ.pop(CLAUDE_OAUTH_TOKEN_ENV, None) or None


_CLAUDE_OAUTH_TOKEN = _hold_claude_oauth_token()

# Cost guard (per cycle) — per-AGENT cap. One cycle processes up to N agents;
# 1 agent = 1 Haiku call (multiple signals merged into a single multi-hunk diff).
# default = ALL agents (every agent with 1+ prior-day failure signal).
# Override via AUTOAGENT_AGENT_LIMIT env or --limit.
DEFAULT_PATTERN_LIMIT = int(os.environ.get("AUTOAGENT_AGENT_LIMIT", "0") or "0")
# 0 = unlimited (ALL agents). _resolve_agent_limit() maps 0/negative → unlimited sentinel.
# Per-call Haiku CLI timeout (seconds). 180 ≈ 2.1x the worst healthy generation
# (84.2s; median ~79s), so a slow-but-healthy call finishes on attempt 1 instead
# of dying at the subprocess kill. Env-overridable like the backoff/threshold vars.
HAIKU_TIMEOUT_SEC = int(os.environ.get("AUTOAGENT_HAIKU_TIMEOUT_SEC", "180") or "180")
# Timeout-class escalated retry bound — also the in-cycle discriminator ceiling:
# a call that completes here was slow generation, one that times out here is a
# true stall.
HAIKU_ESCALATED_TIMEOUT_SEC = int(
    os.environ.get("AUTOAGENT_HAIKU_ESCALATED_TIMEOUT_SEC", "300") or "300"
)
if HAIKU_ESCALATED_TIMEOUT_SEC < HAIKU_TIMEOUT_SEC:
    # An escalated bound below the base would DE-escalate the retry — clamp loudly
    # rather than absorb (the daemon must still run, so no raise).
    sys.stderr.write(
        "[daemon-cycle] WARN: AUTOAGENT_HAIKU_ESCALATED_TIMEOUT_SEC="
        f"{HAIKU_ESCALATED_TIMEOUT_SEC}s < AUTOAGENT_HAIKU_TIMEOUT_SEC="
        f"{HAIKU_TIMEOUT_SEC}s — clamping escalated to base\n"
    )
    HAIKU_ESCALATED_TIMEOUT_SEC = HAIKU_TIMEOUT_SEC
# Budget ceiling + model id read from the daemon-config.json SoT via the shared
# loader (hooks/daemon_config.py), which degrades to its own fallback literals on
# a missing/corrupt file — NEVER raises (test modules import at collection time).
# The literals and their sizing rationale live at that loader's _FALLBACK, not
# restated here. Cycle cost ceiling: agents-per-cycle × the per-call cap.
from daemon_config import (  # noqa: E402 — hooks dir prepended above (repo-relative + $HOME)
    WORKER_MAX_BUDGET_USD,
    WORKER_MODEL,
    PRE_VERIFY_MAX_BUDGET_USD,
    TIER_KNOBS,
    KNOB_ERRORS,
    CONFIG_PATH as DAEMON_CONFIG_PATH,
)

# Per-cycle agent cap sentinel — 0/negative/None → unlimited (ALL agents).
# Positive int → ceiling. cost_guard is informational only (not a gate).
UNLIMITED_AGENTS = 1_000_000

# Chronic Haiku-timeout back-off (generation side) -------------------------
#
# A candidate (target_file) whose Haiku dry-run keeps timing out re-selects from
# core.learning_log EVERY cycle (read_user_pending_patterns has no memory of
# prior generation failures), burning the base+escalated timeout ladder
# (HAIKU_TIMEOUT_SEC + HAIKU_ESCALATED_TIMEOUT_SEC) + emitting an
# `error` that flips the whole cycle to 'partial'. The apply-side stale-drain
# (daemon-apply.sh mark_stale_attempt) bounds APPLY-side stale diffs, but the
# GENERATION-side chronic timeout had NO back-off at all. This threshold bounds
# it: after N CONSECUTIVE Haiku-timeouts on the SAME target_file (counted from the
# persisted core.autoagent_proposals rows), the generation path STOPS re-invoking
# Haiku for that target and instead emits a loud, observable 'unadjudicated' marker row
# (no Haiku spend, no `error` → no spurious 'partial'). A single non-timeout row
# (e.g. an 'ok' generation) breaks the streak and re-arms the candidate, so a
# transiently-flaky-but-occasionally-generatable target recovers on its own.
# Default 3 mirrors AUTOAGENT_STALE_DRAIN_THRESHOLD; env-overridable.
TIMEOUT_BACKOFF_THRESHOLD = int(
    os.environ.get("AUTOAGENT_TIMEOUT_BACKOFF_THRESHOLD", "3") or "3"
)
# Rationale prefix written by _invoke_haiku_cli on TimeoutExpired — the durable,
# queryable signal that a proposal row was a Haiku timeout. MUST stay in sync with
# BOTH emitters: the TimeoutExpired branch in _invoke_haiku_cli and the true-stall
# exhaustion rationale in _run_haiku_with_retry (single SoT for the timeout marker).
HAIKU_TIMEOUT_RATIONALE_PREFIX = "haiku timeout after"
# Every timeout emitter writes the ceiling it was measured against right after the
# prefix, so a stored row's own regime is recoverable from its text alone.
_RECORDED_CEILING_RE = re.compile(
    rf"^{re.escape(HAIKU_TIMEOUT_RATIONALE_PREFIX)}\s+(\d+)s"
)
# Rationale stamped on a back-off skip row (observable, grep-able). N filled in.
TIMEOUT_BACKOFF_RATIONALE_PREFIX = "chronic haiku-timeout back-off"
TIMEOUT_BACKOFF_RATIONALE_TEMPLATE = (
    TIMEOUT_BACKOFF_RATIONALE_PREFIX + ": {n} consecutive timeouts on this target "
    "(threshold {thr}) — generation snoozed to stop burning budget; recovers on "
    "the next non-timeout generation. Resolve the candidate or raise the timeout."
)
# haiku_status of a back-off row — both all-reject counters exclude it: a marker is
# neither pipeline output nor a rejection.
TIMEOUT_BACKOFF_HAIKU_STATUS = "skipped:chronic-timeout-backoff"
TIMEOUT_BACKOFF_PROBE_ENV = "AUTOAGENT_TIMEOUT_BACKOFF_PROBE_CYCLES"
# Self-lock guard: the documented recovery ("a non-timeout row breaks the streak")
# names an actor the closed gate suppresses, so the state is unreachable from
# inside itself. After this many CONSECUTIVE back-off cycles the gate opens for
# exactly one cycle — that probe is the missing actor. Clamped at 1: a bound below
# it probes every cycle, silently disabling the protection.
TIMEOUT_BACKOFF_PROBE_CYCLES = max(
    1, int(os.environ.get(TIMEOUT_BACKOFF_PROBE_ENV, "3") or "3")
)

# Haiku failure-class de-conflation (kill-streak root-cause fix) ------------
#
# A Haiku invocation can fail two structurally distinct ways:
#   - QUALITY reject — the model produced a genuine parsed candidate
#     (parse_mode strict/fuzzy) that the pre-verify / review side REFUSED.
#     This is real adjudication → it advances the kill streak.
#   - NON-ADJUDICATION — the candidate was never genuinely adjudicated
#     (infra non-zero exit, quota cap, local budget cap, transient overload,
#     chronic timeout, empty/error output, mechanical supersede). No quality
#     verdict was ever rendered → it MUST NOT advance the kill streak.
# consecutive_reject_count historically de-conflated ONLY supersede + timeout
# by rationale.startswith(...), so structurally-identical infra rationales
# ('haiku non-zero exit {rc}', 'haiku quota limit detected', budget/transient)
# silently advanced the streak → healthy patterns terminalized on infra nights.
# classify_failure_rationale is the SINGLE SoT mapping a persisted rationale
# string → a failure class; the same taxonomy labels the in-cycle structured
# failure_class (FIX #1) so the two cannot diverge.
FAILURE_CLASS_QUALITY = "quality"            # genuine strict/fuzzy reject → advance
FAILURE_CLASS_SKIPPED = "skipped"            # empty / error / file-missing / generic non-zero
FAILURE_CLASS_QUOTA = "quota-limit"          # external usage / quota ceiling
FAILURE_CLASS_BUDGET = "budget-too-low"      # local --max-budget-usd ceiling
FAILURE_CLASS_TRANSIENT = "transient-overload"  # Overloaded / 529 / reset blip
FAILURE_CLASS_TIMEOUT = "chronic-timeout"    # Haiku call timed out
FAILURE_CLASS_SUPERSEDE = "supersede"        # mechanical cross-day supersede
FAILURE_CLASS_AUTH = "auth-failure"          # 401/credential — expired OAuth token
FAILURE_CLASS_PARKED_PATTERN = "parked-pattern"  # apply guard: covering rows all terminal
# ADJUDICATING (advances the streak, like quality) but named apart from it so an
# operator can filter the pattern rows a removal refusal terminalizes: a pattern
# whose only expressible fix needs a removal the loop cannot evidence is one the
# loop should stop regenerating.
FAILURE_CLASS_REMOVAL_REFUSAL = "removal-refusal"

# Non-adjudication classes the kill streak looks PAST. A class NOT in this set
# (notably FAILURE_CLASS_QUALITY and any unrecognized rationale) advances the
# streak — default-to-advance on unknown keeps the kill mechanism armed for
# genuine quality rejects; only a POSITIVELY-matched infra signature is skipped.
_NON_ADJUDICATION_CLASSES = frozenset(
    {
        FAILURE_CLASS_SKIPPED,
        FAILURE_CLASS_QUOTA,
        FAILURE_CLASS_BUDGET,
        FAILURE_CLASS_TRANSIENT,
        FAILURE_CLASS_TIMEOUT,
        FAILURE_CLASS_SUPERSEDE,
        # Auth/401 is INFRA — the kill streak must look PAST it so a credential
        # outage never advances the reject streak (fossilizing healthy agents
        # like dev-shell / dev-front on a credential-expired night).
        FAILURE_CLASS_AUTH,
        # A guarded reject judges the pattern's state, never the candidate diff.
        FAILURE_CLASS_PARKED_PATTERN,
    }
)
# FAILURE_CLASS_REMOVAL_REFUSAL is deliberately ABSENT from the set above — the
# refusal is evidence-based adjudication, so the streak must advance on it.

# Rationale prefix stamped on a proposal the add-only rebuild sites refused
# because its diff carried removed lines. Load-bearing: classify_failure_rationale
# prefix-matches this literal to separate a refusal row from a quality reject.
REMOVAL_REFUSAL_REASON_PREFIX = "removal-preserving refusal"

# Rationale prefix stamped on a proposal REFUSED at the storage entry because its
# diff exceeded STORED_DIFF_CHAR_LIMIT. Unlike REMOVAL_REFUSAL_REASON_PREFIX this
# literal is deliberately NOT prefix-matched by classify_failure_rationale: an
# unrecognized rationale takes that function's default-to-advance QUALITY branch,
# which is the intended disposition. The bound EQUALS DIFF_EXCERPT_CHAR_CAP, so a
# diff past it can never be handed to the verifier whole -- nothing downstream can
# adjudicate it on its own complete evidence, and regenerating the pattern that
# produced it is futile. That is the same ADJUDICATING reading that keeps
# FAILURE_CLASS_REMOVAL_REFUSAL out of _NON_ADJUDICATION_CLASSES. Stated here
# because the outcome arrives via a default: it is a considered disposition, not
# an oversight.
#
# Residual, stated rather than justified away: a LEGITIMATE patch can exceed the
# bound. Live agent bodies reach ~52 KB with EDITABLE regions near 29 KB, so "past
# the bound" is NOT synonymous with "whole-file rewrite" -- do not read the
# neighbouring DIFF_EXCERPT_CHAR_CAP note's "<= 8 KB agent body" as a claim that
# bodies are that small; it bounds the cases that cap comfortably fits. Such a
# patch is refused loudly and its pattern terminalizes. Accepted, because raising
# the storage bound above the excerpt cap reintroduces exactly the fragment the
# refusal exists to eliminate, and raising BOTH is a separate prompt-cost call.
OVERSIZE_DIFF_REFUSAL_REASON_PREFIX = "oversize-diff refusal"

# Per-call Haiku failure logs — one NON-overwritten file per (date, agent,
# attempt) so the NEXT 04:30 failure carries the full untruncated streams that
# the raw_response[:400] collapse currently destroys.
HAIKU_FAILURE_LOG_DIR = ga_paths.get_log_root() / "autoagent-haiku-failures"
# Bounded FAIL-OPEN reachability probe budget (LLM10 / Loud-Fail): a probe error
# must never fail or block the cycle.
HAIKU_PROBE_HOST = "api.anthropic.com"
HAIKU_PROBE_PORT = 443
HAIKU_PROBE_TIMEOUT_SEC = 2.0

# Cycle-level all-reject alert ----------------------------------------------
#
# N CONSECUTIVE cycles in which EVERY proposal was rejected means the generation
# pipeline yields nothing actionable — a systemic gate regression, not N
# independent quality rejects (the R1 containment break presented exactly this
# way: a layout change silently rejected 100% of proposals every cycle).
# Both walks therefore count only ADJUDICATING rejects, through the same
# classify_failure_rationale + _NON_ADJUDICATION_CLASSES SoT the per-pattern kill
# streak uses: a supersede, parked, quota, auth or back-off row is not a gate
# verdict, so a date holding only those drops out like a quiet night.
# run_cycle counts the CURRENT in-memory cycle plus the leading run of persisted
# all-reject cycle_dates; any cycle with >=1 non-rejected proposal breaks the
# streak. Default 3 mirrors TIMEOUT_BACKOFF_THRESHOLD; env-overridable.
ALL_REJECT_ALERT_THRESHOLD = int(
    os.environ.get("AUTOAGENT_ALL_REJECT_ALERT_THRESHOLD", "3") or "3"
)
# eval_result stamped on the alert loop event (grep-able, monitor-surfaced).
ALL_REJECT_ALERT_EVAL_RESULT = "all-reject-alert"
# eval_result stamped on the credential-outage loop event (grep-able).
AUTH_OUTAGE_EVAL_RESULT = "auth-outage"

# eval_result of the post-apply regression WARN loop event (alert_post_apply_regression)
# DETECTION-ONLY, no auto-revert → a weeks-late revert clobbers intervening user edits
# No safety-queue insert — that queue stays reserved for irreversible external effects
POST_APPLY_REGRESSION_EVAL_RESULT = "post-apply-regression"

# Days-since-last-applied corroborating crit (FIX #4) -----------------------
#
# Secondary signal CONJOINED with the all-reject-streak leg: a slow-bleed
# regression where occasional non-rejected-but-never-applied rows keep resetting
# the all-reject streak yet nothing ever lands. Widens detection without firing
# alone — it is AND-gated behind "this cycle ingested input and all of it
# rejected", so a legitimately quiet (patches=[]) night never trips it.
# Default 14 days; env-overridable.
DAYS_SINCE_APPLIED_CRIT_THRESHOLD = int(
    os.environ.get("AUTOAGENT_DAYS_SINCE_APPLIED_THRESHOLD", "14") or "14"
)


class ExitCode(IntEnum):
    """Named non-zero `_main` exit codes, one per loud-fail its caller tells apart."""

    # systemic zero-output regression — the launchd wrapper never sees a clean 0
    CYCLE_REGRESSION = 6
    # PG fault in the auth-mislabel backfill — distinct from a generation regression
    BACKFILL_PG = 7
    # parked-pattern guard failed (read, input or write) — empty stdout, nothing applies
    PARKED_GUARD_FAILURE = 8
    # rejected daemon-config.json tier knob — the CLI would silently run its default
    DAEMON_CONFIG_INVALID = 9
    # unadjudicated backfill deferred: sandbox DB, unreadable ps listing, live cycle, label absent
    BACKFILL_DEFERRED = 10
    # unadjudicated backfill caller holds no .apply-lock in the mode's ancestor chain
    BACKFILL_LOCK_NOT_HELD = 11
    # credential outage (cost guard 'infra_fault') — wins over CYCLE_REGRESSION, its consequence
    AUTH_OUTAGE = 12
    # unadjudicated backfill committed but its completion record or marker removal failed
    BACKFILL_RECORD_FAILED = 13
    # --aa-start refused, nothing written — the stderr line names the AA.REFUSAL cause
    AA_START_REFUSED = 14
    # writing cycle refused before any stage — the code tree is not its install
    CYCLE_INSTALL_REFUSED = 15
    # --aa-invalidate refused, nothing written — the stderr line names the AA.REFUSAL cause
    AA_INVALIDATION_REFUSED = 16
    # --aa-invalidate on the open start without --confirm-open-aa, nothing written — irreversible
    AA_INVALIDATION_UNCONFIRMED = 17
    # --approve-trial refused, nothing written — the stderr line names why
    TRIAL_APPROVAL_REFUSED = 18


# Intra-cycle Haiku spacing (FIX #5) ----------------------------------------
#
# Bounded inter-call sleep between per-agent Haiku calls in _run_generation_loop
# so the cycle does not self-contend its shared OAuth/usage window. Applied only
# after a real call (not skip_haiku / not back-off). Small enough never to
# materially lengthen a healthy cycle; env-overridable / 0 disables.
INTER_CALL_SPACING_SEC = float(
    os.environ.get("AUTOAGENT_INTER_CALL_SPACING_SEC", "2.0") or "2.0"
)

# Generation-side pattern lifecycle (anti-fossil) ---------------------------
#
# Two intake gates stop a core.learning_log pattern from regenerating proposals
# forever once the live evidence stopped supporting it:
#   1) reject-streak snooze — N CONSECUTIVE genuinely-rejected proposals for the
#      same pattern+agent transition the learning_log row to terminal 'rejected'
#      ("LearningStatus" has no 'snoozed' value; a re-arm must first clear or
#      scope that reject evidence — a bare status reset re-derives the streak
#      and re-parks in the same cycle, see REJECT_STREAK_REASON_TEMPLATE).
#   2) pair re-check — the keyed pattern's S2f pair (the aggregator's UTC-day
#      detection + confirmation windows) no longer passes its floor → skip this
#      cycle only (transient: the pattern re-arms by itself when its pair passes).
# Default 3 mirrors TIMEOUT_BACKOFF_THRESHOLD; env-overridable.
REJECT_STREAK_THRESHOLD = int(
    os.environ.get("AUTOAGENT_REJECT_STREAK_THRESHOLD", "3") or "3"
)
# last_transition_reason stamped on a reject-streak snooze (grep-able audit trail).
# Structurally the repeat-apply cap, and its tail is sized the same way (see
# APPLY_CAP_REASON_TEMPLATE below): consecutive_reject_count is recomputed each
# cycle from the same _fetch_proposal_history rows, and the streak breaks ONLY on
# a covering 'applied'/'approved' row — which a parked pattern can never produce,
# because intake selects 'identified' only and a rejected row proposes nothing.
# So the streak is frozen and a manual status reset re-derives it and re-parks in
# the same cycle. The "re-arms by itself when its pair passes" clause in the
# block comment above belongs to gate (2) pair re-check, NOT to this gate.
REJECT_STREAK_REASON_TEMPLATE = (
    "reject-streak snooze: {n} consecutive rejected proposals (threshold {thr}) "
    "— NOT self re-arming: a status reset to 'identified' does not re-arm it — "
    "the streak is recomputed each cycle from this agent's proposal history and "
    "breaks only on a covering applied/approved row, which a parked pattern can "
    "never produce, so the row re-parks next run, overwriting its park time and "
    "reason. A real re-arm must first clear or scope that reject evidence; until "
    "then leave the status alone."
)
# last_transition_reason stamped on a non-auto-fixable (out-of-region MODIFY)
# terminalization (RC3). The add-only synthesis pipeline can never express a
# removal, so a proposal that MODIFIES a line outside every editable region is
# rejected by the landing-zone guard EVERY cycle — re-deriving it is wasted work
# and the generator re-selects it forever. Terminalize so intake stops selecting
# it; re-arm only after the target is wrapped in an EDITABLE region.
NON_AUTO_FIXABLE_REASON = (
    "non-auto-fixable: proposal modifies a line OUTSIDE every editable region "
    "(structural — add-only synthesis cannot express the removal) — re-arm by "
    "wrapping the target in an EDITABLE region then resetting status to 'identified'"
)
# last_transition_reason stamped on a reverted-pattern snooze: a human/CLI
# back-out of an APPLIED proposal (status 'reverted') is the strongest terminal
# verdict — regenerating from the same pattern would re-propose the exact
# change a human just backed out.
# Same tail correction and the same sizing discipline as APPLY_CAP_REASON_TEMPLATE
# below: the head is fixed here (no substitution), so the budget is simply
# LEARNING_LOG_REASON_MAX minus its length. Pinned by test_reason_tail_budget.py.
REVERTED_SNOOZE_REASON = (
    "reverted snooze: a covering applied proposal was reverted (human/CLI "
    "back-out) — pattern excluded from re-application; NOT self re-arming: a "
    "status reset to 'identified' does not re-arm it — the snooze is re-derived "
    "each cycle from the reverted proposal rows in the same history window, so "
    "the row re-parks next run, overwriting its park time and reason. A real "
    "re-arm must first clear or scope that reverted-apply evidence; until then "
    "leave the status alone."
)
# Repeat-apply cap. Non-redundant with the reject-streak gate precisely because
# an 'applied' row RESETS that streak (consecutive_reject_count breaks on it), so
# an apply/reject alternation regenerates forever and every apply stacks another
# prose rule onto the same LIVE agent body — the observed fossil landed four
# budget thresholds on one agent where the 65% rule makes the 70%/80% rules
# structurally unreachable. The harm is ACCUMULATION of contradictory rules, not
# proposal rate, so this is a hard cap (no self re-arm) rather than a cooldown:
# a rate limiter would leave the accumulation path open.
# Default 3 mirrors REJECT_STREAK_THRESHOLD / ALL_REJECT_ALERT_THRESHOLD, and
# stays well inside _fetch_proposal_history's LIMIT 50 window (~45 days at the
# observed per-agent proposal rate) so the cap cannot silently un-arm as older
# applies scroll off — a materially larger cap would forfeit that guarantee.
APPLY_CAP_THRESHOLD = int(os.environ.get("AUTOAGENT_APPLY_CAP_THRESHOLD", "3") or "3")
# last_transition_reason stamped on a repeat-apply cap. The wording is
# load-bearing: terminal 'rejected' means STOP PROPOSING and NOTHING else. The
# targeted signal is still live (the overage counters keep recording it), so this
# row is an OPEN item awaiting a human design decision. Never restate this
# transition as resolved / fixed / closed, and never route it through the
# applied-discharge path — that would claim a resolution the evidence refutes.
# The tail is sized, not transcribed: everything through "another patch — " is
# the head the monitor's parked count and the lifecycle test key on, and the
# write path silently slices the whole reason to LEARNING_LOG_REASON_MAX, so the
# tail's budget is that ceiling minus the WIDEST formatted head (the {n}/{thr}
# substitution moves it). test_reason_tail_budget.py derives both sides and
# fails if a future edit outgrows the budget.
APPLY_CAP_REASON_TEMPLATE = (
    "repeat-apply cap: {n} applied proposals (cap {thr}) did NOT abate the "
    "signal — STOP PROPOSING; the underlying problem is UNRESOLVED and needs a "
    "human design decision, not another patch — NOT self re-arming: a status "
    "reset to 'identified' does not re-arm it — the cap is recomputed each "
    "cycle from this agent's applied-proposal history, so the row re-parks next "
    "run, overwriting its park time and reason. A real re-arm must first clear "
    "or scope that apply evidence; until then leave the status alone."
)
# Mirrors learning-aggregator.py _NUMERIC_RE (pattern-signature normalization).
# The proposal-history match must strip the SAME volatile numerics the aggregator
# strips when computing pattern_signature, or legacy numeric proposal labels
# ("failure rate 47%") never match their stripped signature ("failure rate "). Keep in sync;
# drift fails OPEN (missed match → no snooze).
_PATTERN_NUMERIC_RE = re.compile(
    r"\d[\d.]*%?|\d{4}-\d{2}-\d{2}|avg [\d.]+|score \d+|\d+/\d+"
)
# Pattern-1 FAIL literals — the stable pattern_signature core (G2: never remapped).
# Defined here as the single in-file source of truth so _FAIL_COUNT_LABEL_PREFIXES
# references them directly; the SOFT display labels + full decouple rationale follow
# below (kept in sync with PATTERN1_FAIL_LABEL / PATTERN1_SOFT_LABEL in
# learning-aggregator.py, which daemon_cycle.py does not import).
PATTERN1_FAIL_LABEL_EN = "repeated failure by same agent"
PATTERN1_FAIL_LABEL_KO = "동일 에이전트 반복 실패"
# Pattern-1 signature cores — current English emit + the legacy Korean rows still live
# in core.learning_log. Labels were deliberately kept verbatim through the AP-3
# multi-signal re-key (pattern_signature stability), so these prefixes match both
# pre- and post-re-key rows.
_FAIL_COUNT_LABEL_PREFIXES = (
    PATTERN1_FAIL_LABEL_EN,
    PATTERN1_FAIL_LABEL_KO,
)
# Loop-event token for the intake pair re-check's skip; the monitor's suppression board
# buckets this literal (improvement.ts → SUPPRESSION_EVAL_RESULTS).
PAIR_FAIL_EVAL = "stale-pattern-skip"

# Intake eligibility is the primary metric key: a row without one is a discovery
# row (a self-reported family) that no trial can measure, so intake skips it
# loudly every cycle (stderr WARN + loop event) instead of generating from it.
NO_METRIC_KEY_EVAL = "no-metric-key"
NO_METRIC_KEY_REASON = (
    "no metric key: a discovery row with no primary metric — skipped at intake; "
    "only a keyed pattern is eligible"
)

# Pattern-1 DISPLAY label decouple (mirror of learning-aggregator.py P3a). The
# title "repeated failure by same agent" / "동일 에이전트 반복 실패" is a FACTUAL
# MISLABEL under the fleet-wide result=fail=0 regime: the trigger is keyed on a SOFT
# negative-signal OR-superset (review_flag / done_with_concerns / blocked /
# revision_count>=2), NOT result=fail. The displayed/persisted pattern_label is
# remapped to the accurate SOFT label, while the pattern_signature CORE stays the
# FAIL literal so _FAIL_COUNT_LABEL_PREFIXES startswith-matching + the accumulated
# core.learning_log rows survive (G2 — NO signature/prefix rename here).
#
# daemon_cycle.py does NOT import learning-aggregator.py, so the literals are copied
# verbatim (keep in sync with PATTERN1_FAIL_LABEL / PATTERN1_SOFT_LABEL there).
#
# The remap is UNCONDITIONAL (always SOFT), valid ONLY under the fail=0 invariant —
# has_actual_fail is unpersisted, so it cannot be recomputed at display time without
# re-reading live outcomes (that would be R3, rejected for window-SoT drift). The R2
# trigger (persist a soft/hard marker keyed on the first genuine result=fail
# pattern-1) is documented but NOT built — premature for a signal that has never
# once fired (no result=fail row among the recorded outcomes).
PATTERN1_SOFT_LABEL_EN = "recurring negative-signal concentration"
PATTERN1_SOFT_LABEL_KO = "반복적 부정 신호 집중"
# Forward DISPLAY map (FAIL literal → SOFT literal): applied to the persisted
# proposal pattern_label only. Inverse CANON map (SOFT literal → FAIL literal):
# applied to BOTH sides of _covers_pattern_label so the FAIL-anchored intake label
# (reconstructed from the stable signature, never remapped per G2) still covers the
# remapped SOFT stored proposal_label. Both maps key on the stable FAIL literals.
_DISPLAY_SOFT_MAP: dict[str, str] = {
    PATTERN1_FAIL_LABEL_EN: PATTERN1_SOFT_LABEL_EN,
    PATTERN1_FAIL_LABEL_KO: PATTERN1_SOFT_LABEL_KO,
}
_COVERS_CANON_MAP: dict[str, str] = {soft: fail for fail, soft in _DISPLAY_SOFT_MAP.items()}


def _apply_label_map(label: str, mapping: dict[str, str]) -> str:
    """Apply a literal-substring substitution map to ``label``.

    ``str.replace`` is already a no-op when the source literal is absent, so no
    pre-membership guard is needed (the guard would be dead code).
    """
    for src, dst in mapping.items():
        label = label.replace(src, dst)
    return label


def _remap_display_label(label: str) -> str:
    """Remap the pattern-1 FAIL display literal (EN+KO) to the accurate SOFT label
    in a persisted/displayed proposal label.

    Substring replace (the label may be the bare literal OR embedded in a
    multi-signal ``... (a / b)`` join). The pattern_signature core is untouched —
    the intake-side Pattern.label (signature-derived) stays FAIL (G2), so the
    anti-fossil gates keep matching on the stable prefix.
    """
    return _apply_label_map(label, _DISPLAY_SOFT_MAP)


def _canon_cover_label(label: str) -> str:
    """Canonicalize a label to its FAIL signature core (SOFT→FAIL substring replace)
    before coverage containment.

    Without this, after the display remap (T1/T2) + the data relabel (T3) the
    FAIL-anchored intake label no longer covers the now-SOFT stored proposal_label,
    so the reject-streak / non-auto-fixable gates stop terminalizing pattern-1 rows
    → systemic re-emit. Keyed on the stable FAIL literals (G2-compliant).
    """
    return _apply_label_map(label, _COVERS_CANON_MAP)

# Classification thresholds
BODY_AUTO_LINE_LIMIT = 5

# Frontmatter identity fields — touching any of these forces dry-run.
FRONTMATTER_IDENTITY_FIELDS = frozenset(
    {"name", "description", "tools", "skills", "scope", "model", "maxTurns"}
)

Classification = Literal["body-auto", "frontmatter-dryrun", "reject"]

# 2-tier approval (auto/safety). 'safety' fires only on irreversible/external
# effects per core-security.md "High-impact actions"; quality issues are
# auto-rejected (the impl-retry absorbs the recoverable subset upstream).

ApprovalTier = Literal["auto", "safety", ""]

# Sensitive target-path patterns (filename basenames / suffix matches).
# Match against `Path(target_file).name` AND any parent component to catch
# absolute paths like ~/Library/LaunchAgents/com.claude.monitor.plist.
# Rationale per core-security.md "High-impact actions" + orchestrator-role.md
# "Self-Improvement User-Approval Trigger":
#   - GLOBAL_RULES / scope-security.md: absolute-rule weakening
#   - .env: credential file (LLM02 Sensitive Information)
#   - com.claude.*.plist / com.glass-atrium.*.plist: launchctl bootstrap
#     surface (TCC / agent loop) — this project's live LaunchAgents are named
#     com.glass-atrium.* (monitor, autoagent-cycle, wiki-compile, ...)
#
# Consumer reach, which bounds what a row here can buy: both consumers pass an
# agent BODY path — classify_safety_tier a target_file built as
# <agents_dir>/<agent>.md, and editable_merge.build_merge_candidate the body it
# merges — so a row whose basename no agent body can carry cannot fire through
# either of them.
#
# That reach is what the tuple's membership is pinned against, and it is a
# CONDITION rather than a property of the rows: rows naming a file no agent body
# can be were dropped because no consumer could present one. A consumer that
# passes arbitrary manifest relpaths puts them back in range, so adding one
# obliges a re-read of this set before it ships.
_SAFETY_SENSITIVE_PATH_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"(^|/)GLASS_ATRIUM_GLOBAL_RULES\.md$"),
    re.compile(r"(^|/)scope-security\.md$"),
    re.compile(r"(^|/)\.env(\.|$)"),
    re.compile(r"(^|/)com\.claude\.[^/]+\.plist$"),
    re.compile(r"(^|/)com\.glass-atrium\.[^/]+\.plist$"),
)

# Sensitive diff-body patterns (word-boundary regex — avoid `farm`/`confirm`
# false positives that triggered the original 3-tier user-queue inflation).
# Per core-security.md High-impact actions (file deletion / external network /
# git push / chmod / TCC / launchctl daemon lifecycle) + dev-db DROP TABLE.
_SAFETY_SENSITIVE_DIFF_PATTERNS: tuple[re.Pattern[str], ...] = (
    # File deletion — rm plus a short-flag cluster of only r/R/f/F
    # a mixed cluster (`-rfv`, `-fq`) is an accepted gap the trailing `\b` denies
    # Residual: the Tier-2 clause line in core-learning-log.md fires here — its
    # own flag spelling precedes the DB row that also matches that same line
    re.compile(r"\brm\s+-[rRfF]+\b"),
    # Permission / ACL changes
    re.compile(r"\bchmod\b"),
    re.compile(r"\bchown\b"),
    # macOS TCC reset
    re.compile(r"\btccutil\b"),
    # launchctl daemon lifecycle — modern verbs + still-functional legacy load/unload
    re.compile(r"\blaunchctl\s+(bootstrap|bootout|kickstart|load|unload)\b"),
    # git force-push — a force flag STANDING ALONE after whitespace, anywhere
    # later on a `git push` line; the `.*` spans the line, so a chained line's
    # unrelated force flag fires too
    # pair kept split so the loud WARN still names the matched flag
    # bundled short-flag cluster (`-fq`) = accepted gap, the trailing `\b` denies it
    # Residual: two non-fixture rule-prose lines fire here (git-workflow, learning-log)
    # Pre-existing: the flag-adjacent form these rows widened fired on both too
    # Reachable route targets agents/<name>.md, so the path axis reads that path
    # → no rules-file path pattern backstops those fires; the diff axis routes them
    re.compile(r"\bgit\s+push\b.*\s--force\b"),
    re.compile(r"\bgit\s+push\b.*\s-f\b"),
    # DB drop
    re.compile(r"\bDROP\s+TABLE\b", re.IGNORECASE),
    re.compile(r"\bDROP\s+DATABASE\b", re.IGNORECASE),
    # Dynamic-execution constructs (LLM05 Improper Output Handling)
    re.compile(r"\beval\s*\("),
    # Optional `Sync` group → the bare and execSync call forms both fire
    # Fail-closed cost, accepted: a prohibition naming the call form with a paren
    # (`execSync (`) matches too → a proposal adding such prose routes to safety
    # execFile / execFileSync stay uncovered — named as a limit, not a claim
    re.compile(r"\bexec(?:Sync)?\s*\("),
    # Inherited-tree baseline hazards (a body recipe prescribing a raw working-
    # tree reset). A bare `git stash` (incl. `git stash && ...`) discards the
    # tree onto a shared, session-crossing stash stack with no restore guarantee;
    # `git stash pop` compounds it (silently drops the entry on a conflict). The
    # negative lookahead keeps the SAFE tagged-stash recipe — `git stash push` /
    # `apply` / `list` — clean, and defers the destructive `clear` / `drop`
    # subcommands to their own pattern below (so each is a live, distinct match).
    re.compile(r"\bgit\s+stash\b(?!\s+(?:push|apply|list|clear|drop))"),
    # `git stash clear` wipes ALL stashes; `git stash drop [stash@{N}]` deletes
    # one — both irreversible.
    re.compile(r"\bgit\s+stash\s+(?:clear|drop)\b"),
    # `git reset --hard` discards uncommitted work + moves HEAD irreversibly.
    re.compile(r"\bgit\s+reset\s+--hard\b"),
    # `git checkout .` / `git checkout -- .` (bare-dot pathspec, optional `--`
    # separator) discard ALL unstaged tree changes. Bare-dot only: a single-path
    # checkout (`git checkout .gitignore` / `-- .gitignore` / `./src`) and a
    # branch checkout (`git checkout feature`) stay clean.
    re.compile(r"\bgit\s+checkout\s+(?:--\s+)?\.(?=\s|$)"),
    # `git restore .` / `git restore --worktree .` are the modern equivalent of
    # `git checkout .` — both discard ALL working-tree changes. Bare-dot only: a
    # specific-file restore (`git restore path/to/file.ts`) and a `--staged`-only
    # unstage (`git restore --staged .`, working tree preserved) stay clean.
    re.compile(r"\bgit\s+restore\s+(?:--worktree\s+)?\.(?=\s|$)"),
    # `git clean -f` / `--force` (force flag in any short-flag cluster) deletes
    # untracked files irreversibly; a dry-run (`-n`, no `f`) stays clean.
    re.compile(r"\bgit\s+clean\s+(?:-\S+\s+)*(?:-[a-zA-Z]*f|--force\b)"),
    # Published-history rewrite → backs the Tier-2 clause "rebase published branch"
    # Fires on the two-token `git` + `rebase` spelling — whitespace between the
    # tokens is required, so the hyphen-joined `git-rebase` form stays clean —
    # with a bare operand, `-i`, or `--onto`
    # Fail-closed over-escalation: `--abort` / `--continue` / `--skip` fire too
    # A `rebase-<suffix>` token fires as well — a hyphen satisfies the trailing `\b`
    # Accepted gaps: the `-c` / `-C` prefixed and aliased spellings split the pair
    # Residual: the clause text stays narrower — "published" is not regex-decidable
    re.compile(r"\bgit\s+rebase\b"),
)


# -- shared sensitive-match primitives (single compiled source) -------------
# These two pure functions are the ONE matching implementation over the
# compiled tuples above. classify_safety_tier calls them, and lib/sensitive_patterns.py
# re-exports them so the pattern set is never re-expressed in a second regex
# dialect — a shell-ERE data file in particular is forbidden. That re-export has
# no non-test importer today, but the matchers themselves are reached from
# editable_merge, which the updater shells at its merge stage — so the update
# path consumes them too, not the daemon alone.


def match_sensitive_path(path: str) -> str | None:
    """Return the source of the first sensitive-path pattern matching ``path``,
    else ``None``. Matches ``Path(target_file).name`` AND any parent component
    (the patterns are ``(^|/)...`` anchored) so absolute paths like
    ``~/Library/LaunchAgents/com.claude.monitor.plist`` are caught.
    """
    for pat in _SAFETY_SENSITIVE_PATH_PATTERNS:
        if pat.search(path or ""):
            return pat.pattern
    return None


DiffLineKind = Literal["header", "hunk", "added", "removed", "other"]


def _get_diff_lines(diff: str, *, keepends: bool = False) -> list[str]:
    """Split a diff, or a body compared with one, at ``\\n`` alone, as ``git apply`` reads both.

    ``str.splitlines`` also breaks at FF, U+0085, U+2028 and a lone CR, which hides
    the rest of an added line from every reader. A ``\\r`` ending a line is dropped
    with the newline unless ``keepends``.
    """
    lines = [f"{line}\n" for line in (diff or "").split("\n")]
    lines[-1] = lines[-1][:-1]
    if not lines[-1]:
        lines.pop()
    if keepends:
        return lines
    return [line.removesuffix("\n").removesuffix("\r") for line in lines]


def _get_diff_line_kinds(diff: str) -> list[tuple[DiffLineKind, str]]:
    """Classify each diff line — the one body reading of the safety/count sites.

    A strict superset of ``git apply --recount`` in daemon-apply.sh: after the first
    ``@@`` every ``+``/``-`` line is body, ``+++ ``/``--- `` included, and hunk counts
    are ignored.
    A header is only a ``--- `` line directly followed by ``+++ `` before any hunk.
    """
    lines = _get_diff_lines(diff)
    kinds: list[tuple[DiffLineKind, str]] = []
    in_hunk = False
    for idx, line in enumerate(lines):
        kind: DiffLineKind = "other"
        if line.startswith("@@"):
            in_hunk = True
            kind = "hunk"
        elif not in_hunk and _is_diff_header_line(lines, idx):
            kind = "header"
        elif line.startswith("+"):
            kind = "added"
        elif line.startswith("-"):
            kind = "removed"
        kinds.append((kind, line))
    return kinds


def _is_diff_header_line(lines: list[str], idx: int) -> bool:
    line = lines[idx]
    if line.startswith("--- "):
        return idx + 1 < len(lines) and lines[idx + 1].startswith("+++ ")
    if line.startswith("+++ "):
        return idx > 0 and lines[idx - 1].startswith("--- ")
    return False


def match_sensitive_diff(diff: str) -> str | None:
    """Return the source of the first sensitive-diff pattern matching an ADDED
    line of ``diff``, else ``None``. Added lines are read by
    ``_get_diff_line_kinds`` — context lines are current file state, not the
    patch's introduction.
    """
    for kind, line in _get_diff_line_kinds(diff):
        if kind != "added":
            continue
        body = line[1:]  # strip leading '+'
        for pat in _SAFETY_SENSITIVE_DIFF_PATTERNS:
            if pat.search(body):
                return pat.pattern
    return None


# -- pre-verify config ------------------------------------------------------

# Verification budget per patch — the verifier prompt is small (≤4KB) and the
# rule excerpts are also bounded, so a typical call is cents: at Sonnet 5 rates
# (~$2/MTok input, ~$10/MTok output) it lands around $0.010. The figures here were
# previously computed at Haiku 4.5 rates (~$1/$5 per MTok, ~$0.005/call); they are
# restated for the model the loop actually runs on now.
# PRE_VERIFY_MAX_BUDGET_USD is imported from the daemon-config.json SoT. It and the
# generation cap SHARE A DEFAULT, not a coupling: they are two independent
# BUDGET_DOMAINS keys (budget.pre_verify_max_usd / budget.worker_max_usd), each
# settable on its own from the monitor, and validateBudgetValue validates each one
# in isolation with no cross-field invariant. Editing one leaves the other where it
# was. Both default generously relative to a typical call because a cap set close
# to it causes systematic 5/5 reject.
PRE_VERIFY_TIMEOUT_SEC = 90

# AD-9 evaluator independence (GOAL precedent from CALM self-preference; the CALM
# mapping is inferred, not code-verified — mechanism independently designed here): the
# patch generator runs on WORKER_MODEL; an evaluator systematically favors output from
# its own model class, so the verifier SHOULD run on a different class where
# feasible. AUTOAGENT_PRE_VERIFY_MODEL overrides the verifier model id; when
# absent it defaults to WORKER_MODEL (same class as the author) and the run
# proceeds under a loud advisory — never blocking (ADVISORY-FIRST rollout).
PRE_VERIFY_MODEL = os.environ.get("AUTOAGENT_PRE_VERIFY_MODEL", "").strip() or WORKER_MODEL

# Compliance source files — the verifier reads excerpts and must check
# the patch against all 4 axes independently.
DEFAULT_RULES_DIR = HOME / ".claude" / "rules" / "glass-atrium"
COMPLIANCE_MATRIX_FILE = DEFAULT_RULES_DIR / "core-compliance-matrix.md"
GLOBAL_RULES_FILE = HOME / ".claude" / "agents" / "GLASS_ATRIUM_GLOBAL_RULES.md"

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

# Runaway bounds for the verifier prompt's rule/target excerpts — NOT content
# caps. The excerpts are composed of WHOLE heading blocks, so a bound below the
# corpus size blinds the verifier to every block past it (the canonical Turn
# Budget section of GLOBAL_RULES.md sits well past 6000 chars). Sized above the
# generator-view headroom floor — twice the 51,401-char maximum
# first-editable-region-to-end span over the registry agent corpus — so no live
# body reaches it.
RULE_EXCERPT_CHAR_CAP = 120_000
TARGET_AGENT_EXCERPT_CHAR_CAP = 120_000
# Bound on the diff handed to the verifier. NOT a content cap: past it the
# excerpt is cut at a LINE boundary under an explicit marker (_diff_excerpt), so
# the verifier is never asked to judge a fragment cut mid-word. Sized from the
# incident shape — a single-file EDITABLE-merge diff a little past the former 4000
# bound, one removed and one added line each past ~1.5k chars, rejected on C3 as
# "truncated mid-sentence" — at more than twice that, so a whole hunk pair over
# an <= 8 KB agent body fits. A bound remains, unbounded excerpt
# is forbidden (LLM10 unbounded consumption).
DIFF_EXCERPT_CHAR_CAP = 12_000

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


# -- injected turn-budget text (the pre-verify source the 4 C-slots cannot reach) --
#
# The four compliance slots resolve the matrix, GLOBAL_RULES, one scope-*.md and
# the target body. None of them can reach the turn-budget text the SubagentStart
# injector delivers: _AGENT_SCOPE_MAP resolves ONLY to scope-*.md files, and no
# slot resolves hooks/inject-scope-rules.sh. So a patch duplicating an already
# injected budget bullet reads to C4 as "a NEW rule consistent with the existing
# ones" — a clean PASS. This section attaches that text, budget-family only, so a
# non-budget prompt pays none of its tokens, and labels each block with whether the
# hook rosters actually inject it into the target agent.

# Marker literals — verbatim copies of BUDGET_DEV_MARKER_START/END and
# BUDGET_ANALYSIS_MARKER_START/END in hooks/inject-scope-rules.sh, which
# daemon_cycle.py cannot source (shell). Same keep-in-sync convention as the
# learning-aggregator label literals above; drift fails OPEN — an extraction that
# matches nothing is loud and attaches no block, never a wrong one.
BUDGET_BLOCK_MARKERS: tuple[tuple[str, str, str], ...] = (
    (
        "BUDGET-DEV",
        "<!-- AGENT-INJECT:BUDGET-DEV:START -->",
        "<!-- AGENT-INJECT:BUDGET-DEV:END -->",
    ),
    (
        "BUDGET-ANALYSIS",
        "<!-- AGENT-INJECT:BUDGET-ANALYSIS:START -->",
        "<!-- AGENT-INJECT:BUDGET-ANALYSIS:END -->",
    ),
)
TURN_BUDGET_SRC_NAME = "shared-turn-budget.md"

# Receiving roster of each marker block, by the hook's declaration NAME. Members are
# read from that declaration at assembly time — the hook arrays are the only
# runtime source of who receives a block, and the registry carries no budget field.
BUDGET_BLOCK_ROSTERS: dict[str, str] = {
    "BUDGET-DEV": "BUDGET_DEV_AGENTS",
    "BUDGET-ANALYSIS": "BUDGET_ANALYSIS_AGENTS",
}
TURN_BUDGET_ROSTER_SRC = Path("hooks") / "inject-scope-rules.sh"
TURN_BUDGET_NOT_INJECTED_SIGNAL = "TURN-BUDGET-NOT-INJECTED"
TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL = "TURN-BUDGET-DELIVERY-UNVERIFIED"

# Named signal for an unreadable injected-text source, carried on BOTH channels —
# the reason C3/C4 each carry one: a silently empty slot reads to the verifier as
# "nothing is injected", which is the misjudgement this source exists to prevent.
TURN_BUDGET_UNREADABLE_SIGNAL = "TURN-BUDGET-TEXT-UNREADABLE"

# Attached to every non-budget-family prompt, so the slot always states whether
# the harness looked rather than leaving an unexplained empty block.
TURN_BUDGET_NOT_APPLICABLE = (
    "(not a budget-family patch — no injected turn-budget text is attached for it)"
)

# LABEL leg. Membership is containment against the STABLE pattern_signature core,
# never the free-text label tail: learning-aggregator.py emits
# "size-est under-estimate concentration (avg overrun +N tool_uses)", so equality
# would miss every live row, and a display remap or a multi-signal "(a / b)" join
# moves the core off position 0, so startswith (the _FAIL_COUNT_LABEL_PREFIXES
# shape) would miss those. Copied verbatim from
# SIZE_EST_UNDER_LABEL there (daemon_cycle.py does not import the aggregator).
#
# BUDGET_OVERAGE_LABEL is deliberately NOT a member: it reports a different axis —
# turns spent past a budget, not a size-est under-estimate.
BUDGET_FAMILY_SIGNATURE_CORES = frozenset({"size-est under-estimate concentration"})

# SITE leg. Basename-anchored like _SAFETY_SENSITIVE_PATH_PATTERNS, matched
# against the declared target AND the paths _get_diff_header_paths reads.
#
# GLASS_ATRIUM_GLOBAL_RULES.md is deliberately absent: its Turn Budget section
# already reaches the verifier WHOLE in the C2 slot, so a row for it would attach
# these blocks to every GLOBAL_RULES patch and buy nothing.
_TURN_BUDGET_SITE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"(^|/)shared-turn-budget\.md$"),
    re.compile(r"(^|/)inject-scope-rules\.sh$"),
)
_GIT_QUOTE_ESCAPES: dict[str, int] = {
    "a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92,
}
_GIT_OCTAL_ESCAPE_RE = re.compile(r"[0-3][0-7]{2}")


def _get_diff_header_paths(diff: str) -> list[str]:
    """Return the file paths a diff's header pairs name — path extraction only, never a body reading."""
    paths: list[str] = []
    for _idx, old_text, new_text in _get_diff_header_pairs(diff):
        for text, prefix in ((old_text, "a/"), (new_text, "b/")):
            path = _get_header_path(text, prefix)
            if path:
                paths.append(path)
    return paths


def _get_diff_header_pairs(diff: str) -> list[tuple[int, str, str]]:
    """Return ``(--- line index, old path text, new path text)`` per header pair.

    Before any hunk (or after ``diff --git``) a ``--- `` line directly followed by
    ``+++ `` is a header pair; inside a hunk the pair must also be followed by ``@@``,
    because ``git apply --recount`` applies any other ``--- ``/``+++ `` line as body.
    """
    lines = _get_diff_lines(diff)
    pairs: list[tuple[int, str, str]] = []
    in_hunk = False
    for idx, line in enumerate(lines):
        if line.startswith(("@@", "diff --git ")):
            in_hunk = line.startswith("@@")
            continue
        if not (line.startswith("--- ") and _is_diff_header_line(lines, idx)):
            continue
        if in_hunk and not (idx + 2 < len(lines) and lines[idx + 2].startswith("@@")):
            continue
        pairs.append((idx, line[4:], lines[idx + 1][4:]))
    return pairs


def _get_header_path(text: str, prefix: str) -> str | None:
    """One header's path: cut at the first tab, git-unquoted, ``prefix`` stripped once."""
    path = text.split("\t", 1)[0]
    if len(path) > 1 and path.startswith('"') and path.endswith('"'):
        unquoted = _get_unquoted_git_path(path[1:-1])
        path = path if unquoted is None else unquoted
    if path == "/dev/null":
        return None
    return path.removeprefix(prefix) or None


def _get_unquoted_git_path(body: str) -> str | None:
    """Undo git's C-style path quoting, or None where git's ``unquote_c_style`` fails.

    Mirrors git: an octal escape takes a first digit 0-3 (so every byte fits), and an
    out-of-range, truncated, unknown or trailing escape fails the whole unquote, after
    which ``git apply`` reads the header text raw, quotes included.
    """
    out = bytearray()
    idx = 0
    while idx < len(body):
        if body[idx] != "\\":
            out += body[idx].encode()
            idx += 1
            continue
        escape = body[idx + 1 : idx + 4]
        if _GIT_OCTAL_ESCAPE_RE.fullmatch(escape):
            out.append(int(escape, 8))
            idx += 4
        elif (named := _GIT_QUOTE_ESCAPES.get(escape[:1])) is not None:
            out.append(named)
            idx += 2
        else:
            return None
    return out.decode("utf-8", errors="replace")


def _get_turn_budget_src() -> Path:
    """Resolve the injected turn-budget source (``<base>/scoped/shared-turn-budget.md``).

    Through the C3/C4 ga_paths seam, never a HOME-hardcoded constant like the C1/C2
    file constants: the source is then cwd-independent and follows a redirected
    base root, the same guarantee _get_target_path documents.
    """
    return _get_scoped_dir() / TURN_BUDGET_SRC_NAME


def _read_marker_block(path: Path, start: str, end: str) -> str:
    """Return the lines BETWEEN a marker pair in ``path``, or "" on any miss.

    Deliberately mirrors hooks/inject-scope-rules.sh ``extract_block``, so two
    readers of one marker contract cannot drift apart unnoticed:
      - range selection is CONTAINMENT on a line (its ``sed -n /start/,/end/p``);
      - marker lines are dropped by WHOLE-LINE equality (its ``grep -vxF``);
      - a start with no end runs to EOF, as a sed range does;
      - absent file, unreadable file, or absent start marker → "" (fail-open).

    ONE divergence, stated rather than silent: a sed range RESTARTS, so a repeated
    marker pair yields every occurrence there and only the FIRST here. The source
    carries one pair per name, and a second pair is a corpus defect rather than a
    shape worth mirroring.
    """
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""

    opened = False
    kept: list[str] = []
    for line in lines:
        if not opened:
            opened = start in line
            continue
        if end in line:
            break
        kept.append(line)
    return "\n".join(line for line in kept if line != start)


def _get_budget_rosters() -> dict[str, frozenset[str]] | None:
    """Read each receiving roster from its one-line ``readonly <NAME>="..."`` hook declaration.

    ``None`` when the hook is unreadable or any declaration is missing, so no caller
    claims a delivery it could not read. A line-anchored local parse:
    scripts/agent_lifecycle/readers.py uses package-relative imports the daemon cannot take.
    """
    try:
        text = (ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC).read_text(encoding="utf-8")
    except OSError:
        return None
    rosters: dict[str, frozenset[str]] = {}
    for roster in BUDGET_BLOCK_ROSTERS.values():
        match = re.search(rf'^readonly {roster}="([^"]*)"$', text, re.MULTILINE)
        if match is None:
            return None
        rosters[roster] = frozenset(match.group(1).split())
    return rosters


def _get_agent_body_name(target_file: str) -> str | None:
    """The agent an ``agents/<name>.md`` target is the body of; ``None`` for any other target."""
    path = PurePosixPath(target_file or "")
    if path.parent.name != "agents" or path.suffix != ".md" or path.name == GLOBAL_RULES_FILE.name:
        return None
    return path.stem


def _injected_budget_excerpt(target_file: str) -> str:
    """Compose the budget blocks the hook injects, each labelled with its delivery to ``target_file``."""
    agent = _get_agent_body_name(target_file)
    if agent is None:
        return _compose_budget_blocks(
            BUDGET_BLOCK_MARKERS, lambda name: f"every {BUDGET_BLOCK_ROSTERS[name]} member"
        )
    rosters = _get_budget_rosters()
    if rosters is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: {TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL} — budget rosters "
            f"unreadable in {ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC}; "
            f"no block attached for {agent}\n"
        )
        return _get_delivery_unverified_line(agent)
    received = tuple(m for m in BUDGET_BLOCK_MARKERS if agent in rosters[BUDGET_BLOCK_ROSTERS[m[0]]])
    if not received:
        return (
            f"{TURN_BUDGET_NOT_INJECTED_SIGNAL}: {agent} is in no budget injection roster, so "
            "the hook delivers no budget block to it. Budget text in its own body is its "
            "designed path, and there is no injected text to compare a restatement against."
        )
    return _compose_budget_blocks(
        received, lambda name: f"THIS target agent ({agent}, a {BUDGET_BLOCK_ROSTERS[name]} member)"
    )


def _get_delivery_unverified_line(agent: str) -> str:
    """The slot line for rosters that could not be read — never a delivery claim."""
    src = ga_paths.get_base_root() / TURN_BUDGET_ROSTER_SRC
    return (
        f"{TURN_BUDGET_DELIVERY_UNVERIFIED_SIGNAL}: the injection rosters in {src} could "
        f"not be read, so whether any budget block reaches {agent} is unknown. No block "
        "is attached and none is claimed injected."
    )


def _compose_budget_blocks(
    markers: tuple[tuple[str, str, str], ...], recipient: Callable[[str], str]
) -> str:
    """Read each marker block and label it with the ``recipient`` the hook injects it into."""
    src = _get_turn_budget_src()
    parts: list[str] = []
    for name, start, end in markers:
        block = _read_marker_block(src, start, end)
        if not block.strip():
            sys.stderr.write(
                f"[daemon-cycle] WARN: {TURN_BUDGET_UNREADABLE_SIGNAL} — {name} block "
                f"empty or markers absent in {src}\n"
            )
            continue
        parts.append(f"[{name} — injected at spawn into {recipient(name)}]\n{block}")
    if not parts:
        return (
            f"{TURN_BUDGET_UNREADABLE_SIGNAL}: no injected turn-budget block resolved "
            f"from {src}, so this prompt cannot show what the target agent receives at spawn."
        )
    return "\n\n".join(parts)


def match_turn_budget_site(target_file: str, diff: str) -> str | None:
    """Return the source of the first turn-budget site pattern the patch touches.

    The declared target AND the diff's own header paths are both inspected — a
    patch can be filed against one path and carry hunks against another.
    """
    candidates = [target_file or "", *_get_diff_header_paths(diff)]
    for candidate in candidates:
        for pat in _TURN_BUDGET_SITE_PATTERNS:
            if pat.search(candidate):
                return pat.pattern
    return None


def match_budget_family(pattern_label: str, target_file: str, diff: str) -> str | None:
    """Return the leg identifying a budget-family proposal, else ``None``.

    An OR of two legs, each covering the other's blind spot: the LABEL leg misses
    a patch editing budget text under an unrelated label, and the SITE leg misses
    a budget-family label patching an agent body.
    """
    label = pattern_label or ""
    for core in sorted(BUDGET_FAMILY_SIGNATURE_CORES):
        if core in label:
            return f"label:{core}"
    site = match_turn_budget_site(target_file, diff)
    return f"site:{site}" if site else None


# -- Promotion tier label ---------------------------------------------------
#
# promotion_tier is a proposal-row label only: run_cycle stamps the 'mention' floor
# → no tier gates generation or apply; a pre-registered row lands only on its live
# trial's win.

# Add lib/ to sys.path — the daemon runs from autoagent root, where lib/ may not
# be on the path automatically.
_AUTOAGENT_LIB_DIR = Path(__file__).resolve().parent / "lib"
if str(_AUTOAGENT_LIB_DIR) not in sys.path:
    sys.path.insert(0, str(_AUTOAGENT_LIB_DIR))
try:
    from confidence import (  # noqa: E402
        POST_APPLY_REGRESSION_MIN_POST_OBSERVATIONS,
        POST_APPLY_REGRESSION_RATE_DELTA,
        beta_smoothed_rate,
    )

    HAS_CONFIDENCE_LIB = True
except Exception as _conf_import_exc:  # noqa: BLE001 — lib missing → graceful skip
    HAS_CONFIDENCE_LIB = False
    sys.stderr.write(
        f"[daemon-cycle] WARN: confidence lib import failed — "
        f"post-apply regression alert disabled: "
        f"{type(_conf_import_exc).__name__}: {_conf_import_exc}\n"
    )

# Captured, not written: check_pattern_power reports a missing module once per cycle.
_TRIAL_DESIGN_IMPORT_EXC: Exception | None = None
try:
    import trial_design  # noqa: E402
except Exception as _trial_design_import_exc:  # noqa: BLE001 — lib missing → unchecked, loudly
    _TRIAL_DESIGN_IMPORT_EXC = _trial_design_import_exc

# Captured, not written: the trial gate refuses every candidate on it, naming the fault.
_LANDING_ZONE_GUARD_IMPORT_EXC: Exception | None = None
try:
    import landing_zone_guard
except Exception as _landing_zone_guard_import_exc:  # noqa: BLE001 — lib missing → trials refused, loudly
    _LANDING_ZONE_GUARD_IMPORT_EXC = _landing_zone_guard_import_exc

# Captured, not written: with no signing module nothing is sealed or verified, so no trial binds,
# no canary is written and no graduation is called — each refusal names the fault.
_DAEMON_SIGNING_IMPORT_EXC: Exception | None = None
try:
    import daemon_signing
except Exception as _daemon_signing_import_exc:  # noqa: BLE001 — lib missing → refused, loudly
    _DAEMON_SIGNING_IMPORT_EXC = _daemon_signing_import_exc

# Cooperative update pause-flag honor (T10) — the python twin of
# scripts/lib/update-pause-flag.sh. While a Glass Atrium update swaps files it
# holds a flag; the daemon cooperatively SUSPENDS its decision-to-run so a cycle
# write never races the update's file swap. A STALE flag (crashed updater) is
# TTL-cleared inside is_pause_active. DAEMON SAFETY: a missing lib degrades to a
# loud WARN + proceed (never break the launchd-live daemon over an absent helper).
try:
    from autoagent_pause import is_pause_active as _update_is_pause_active  # noqa: E402

    HAS_PAUSE_LIB = True
except Exception as _pause_import_exc:  # noqa: BLE001 — lib missing → graceful skip
    HAS_PAUSE_LIB = False
    sys.stderr.write(
        f"[daemon-cycle] WARN: pause-flag lib import failed — update-pause gate "
        f"disabled: {type(_pause_import_exc).__name__}: {_pause_import_exc}\n"
    )

# Rationale persisted on an auto candidate terminalized at generation (vs. emitted
# as auto-pending limbo). Distinct from a quality reject so the board reads true.
# Stable head of the confidence-floor reject reason. classify_failure_rationale
# prefix-matches THIS literal to map a floor-terminalized row to a
# non-adjudication class (so consecutive_reject_count looks past it) — keep the
# reason string below derived from this prefix so the two cannot drift.
_BELOW_FLOOR_REJECT_PREFIX = "deferred: below confidence floor"
_BELOW_FLOOR_REJECT_REASON = (
    f"{_BELOW_FLOOR_REJECT_PREFIX} — auto-apply closed until live trials; "
    "the promotion tier is a label only"
)


# Apply-eligible haiku_status prefix — the SINGLE SoT for the haiku-skip gate the
# apply-side auto-apply path enforces (daemon-apply.sh, dev-shell scope). The
# Tier-1 auto-apply contract (core-learning-log.md Instruction Improvement
# Approval Tier) requires haiku_status=='ok*' IN ADDITION to classification=
# 'body-auto' + approval_tier=='auto'. A Haiku-skipped row (skipped:auth /
# skipped:empty-or-error / NULL) must NOT auto-apply. A LITERAL '== "ok"' would
# wrongly reject the legitimate variants ok:retried / ok:fuzzy-parsed, so the
# gate is a PREFIX match (the SQL `LIKE 'ok%'` equivalent), fail-CLOSED on a
# missing/empty value (NULL is excluded, not silently admitted).
HAIKU_APPLY_ELIGIBLE_PREFIX = "ok"


def is_apply_eligible_haiku_status(haiku_status: str | None) -> bool:
    """Whether a haiku_status passes the apply-side haiku-skip gate.

    Single SoT mirroring the apply-side `LIKE 'ok%'` predicate: the legitimate
    variants ok / ok:retried / ok:fuzzy-parsed pass; every skipped:* / error:*
    value and a missing/empty status FAIL (fail-CLOSED — a Haiku-skipped row is
    never auto-applied).
    """
    return bool(haiku_status) and haiku_status.startswith(HAIKU_APPLY_ELIGIBLE_PREFIX)


# Timeout escalation is an axis ORTHOGONAL to the parse path (strict / fuzzy /
# retried) — composing it as a trailing suffix keeps both facts readable, where
# folding it into parse_mode destroyed whichever axis was written second.
ESCALATED_HAIKU_STATUS_SUFFIX = ":escalated"


def build_escalated_haiku_status(base: str, *, escalated_timeout: bool) -> str:
    """Compose the escalation axis onto an ok-arm haiku_status.

    Suffix-only so the 'ok' prefix keeps leading — is_apply_eligible_haiku_status
    (and the apply-side `LIKE 'ok%'` mirror) gate on that prefix. A non-ok base
    is returned untouched: decorating a skipped:*/error: row would forge
    apply-eligibility it never earned.
    """
    if not escalated_timeout:
        return base
    if not base.startswith(HAIKU_APPLY_ELIGIBLE_PREFIX):
        return base
    if base.endswith(ESCALATED_HAIKU_STATUS_SUFFIX):
        return base
    return base + ESCALATED_HAIKU_STATUS_SUFFIX


def is_apply_eligible_patch_dict(patch: dict[str, object]) -> bool:
    """Tested reference spec for the JSON-fallback auto-apply eligibility rule.

    The today-only JSON-report fallback (daemon-apply.sh extract_body_auto_patches)
    selects auto-apply patches from the serialized cycle report. This predicate has
    ZERO production callers — the runtime selector is the python3 heredoc inside
    that bash function. This function is the tested REFERENCE spec for the DEFAULT
    (carve-out-off) fail-closed haiku-skip eligibility rule only: the daemon-apply.sh
    heredoc mirrors THIS default branch, then additionally layers the operator
    carve-out (AUTOAGENT_ALLOW_HAIKU_SKIP — a loud-WARN force-admit of haiku-skipped
    patches) on top, which is OUT of this predicate's scope. So the lockstep is
    partial: it holds for the default gate (a non-'ok' haiku_status row cannot reach
    auto-apply, P3b), not for the carve-out-engaged path the bash heredoc adds.
    A patch dict is auto-apply eligible iff ALL hold:
      - approval_tier == 'auto'   (safety tier stays a human-approval candidate),
      - classification == 'body-auto' (JSON-side label for a pre-verified edit),
      - pre_verify_passed is True (the 4-axis pre-verify gate; fail-CLOSED when the
        key is absent/None/False — a report row without the flag is NOT auto-applied,
        mirroring the backlog SELECT's `pre_verify_passed = true`, DF-17),
      - haiku_status starts with 'ok' (the Haiku-skip gate; fail-CLOSED when the
        key is absent — a report row missing haiku_status is NOT auto-applied).

    Presence-tolerant: `.get(..., "")` defaults make a malformed/partial patch
    dict ineligible rather than raising. `approval_tier` MUST be carried on the
    dict (asdict(PatchResult) always emits it) — its absence is treated as
    ineligible (fail-closed), never as an implicit 'auto'.
    """
    if str(patch.get("approval_tier", "")) != "auto":
        return False
    if str(patch.get("classification", "")) != "body-auto":
        return False
    # pre_verify_passed is bool|None on PatchResult; strict True match (NULL/False/
    # absent excluded) mirrors the backlog SELECT `pre_verify_passed = true`.
    if patch.get("pre_verify_passed") is not True:
        return False
    return is_apply_eligible_haiku_status(str(patch.get("haiku_status", "")))


@dataclass(frozen=True)
class FloorTerminalization:
    """Resolved status of a candidate at the floor.

    `terminalized` is True only for an unbound auto+pending candidate — in that case the
    routing fields carry the rewritten terminal-reject values; otherwise they echo
    the inputs unchanged. `promotion_tier` always echoes its input (a label).
    """

    classification: str
    approval_tier: str
    status_value: str
    rationale: str
    terminalized: bool
    promotion_tier: str


def resolve_floor_terminalization(
    classification: str,
    approval_tier: str,
    status_value: str,
    promotion_tier: str,
    rationale: str,
    *,
    is_bound: bool = False,
) -> FloorTerminalization:
    """Terminalize every auto candidate the cycle bound to no live pre-registration.

    Only a bound candidate is stored pending auto, in trial; its trial's graduation is
    its one apply path. Any other auto+pending candidate would sit pending forever —
    nothing applies it AND auto-tier is not a safety-queue candidate. It is rewritten
    to a terminal 'unadjudicated' row here instead — a hold is not a gate verdict, so
    it never takes 'rejected'.

    The promotion tier is a label only: it never decides the verdict
    and passes through unchanged. Only the unbound (approval_tier='auto',
    status='pending') shape is rewritten. Safety tier (approval_tier='safety') and
    already-terminal rows (rejected / snoozed) pass through unchanged — the human
    approval queue and the existing reject/back-off paths are preserved.

    Args:
        classification: JSON-side label ('body-auto' for an auto candidate).
        approval_tier: 'auto' / 'safety' / '' as resolved upstream.
        status_value: 'pending' / 'rejected' / 'snoozed' as resolved upstream.
        promotion_tier: the candidate's promotion tier label (echoed unchanged).
        rationale: the candidate's current rationale.
        is_bound: the cycle attached a live pre-registration payload to the candidate.

    Returns:
        FloorTerminalization — rewritten reject values when terminalized, else the
        inputs echoed unchanged.
    """
    if is_bound or approval_tier != "auto" or status_value != "pending":
        return FloorTerminalization(
            classification=classification,
            approval_tier=approval_tier,
            status_value=status_value,
            rationale=rationale,
            terminalized=False,
            promotion_tier=promotion_tier,
        )
    return FloorTerminalization(
        classification="reject",
        approval_tier="",
        status_value="unadjudicated",
        rationale=_BELOW_FLOOR_REJECT_REASON,
        terminalized=True,
        promotion_tier=promotion_tier,
    )


# -- Data models ------------------------------------------------------------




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


@dataclass
class CycleReport:
    """Top-level JSON shape written to daemon-reports/."""

    cycle_date: str           # YYYY-MM-DD (UTC)
    generated_at: str         # ISO8601 UTC ms
    patterns_processed: int
    cost_guard: dict[str, str | int]
    patches: list[PatchResult] = field(default_factory=list)
    # 'ok' (default) or 'regression' — set in run_cycle when a systemic
    # zero-output regression is detected (this cycle ingested input and rejected
    # all of it, plus a corroborating crit). _main reads this and exits non-clean
    # so an unattended launchd run STOPS reporting a clean exit 0. A quiet night
    # (patches=[]) leaves this 'ok'.
    cycle_status: str = "ok"
    # None = the ingest did not run (no-write mode).
    manifest_ingest: ManifestIngest | None = None
    # check_pattern_power's verdict → count; every verdict present, zero included.
    power_check: dict[str, int] = field(default_factory=lambda: _get_power_counts())


# -- generation step 1: intake user-pending patterns (PG) -------------------


_TIER_USER_PENDING = "user-pending"
# The intake predicate (status='identified' + tier band 'user-pending'/'llm')
# lives in the PG helper SQL (_pg_learning_dualwrite._PENDING_PATTERNS_SELECT_SQL)
# next to the aggregator's UPSERT — one module owns both sides of the pattern
# hand-off. Daemon-side, every accepted row normalizes to 'user-pending' (the
# legacy 'llm' band folds into the same downstream flow — nothing branches on tier).


def _agent_roster(agents_dir: Path) -> frozenset[str]:
    """Real agent names = stems of the top-level `agents/*.md`, the non-agent charter excluded
    (single SoT for the roster; the agent set of `_get_agent_body_name` and of
    `scripts/update.sh` → `update_roster_names_from_dir`).

    Intake validates the `agent` column against this set so a task_type value
    (e.g. 'bug-fix') accidentally written into the agent column never yields a
    doomed proposal targeting a non-existent 'bug-fix.md'. Glob failure (missing
    dir / perm) → empty set → caller skips validation (fail-open: never drop
    legitimate patterns).
    """
    try:
        return frozenset(
            p.stem for p in agents_dir.glob("*.md") if p.name != GLOBAL_RULES_FILE.name
        )
    except OSError:
        return frozenset()


ROSTER = SimpleNamespace(
    # canonical roster stems carry this prefix (agents/glass-atrium-<bare>.md)
    STEM_PREFIX="glass-atrium-",
    # opening literal the monitor's dormant-reason bucket matches (routes/improvement.ts)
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


def read_user_pending_patterns(
    log_path: Path,
    limit: int,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    *,
    live: bool,
) -> list[Pattern]:
    """Read intake rows from PG core.learning_log, sorted by frequency desc.

    Intake SoT is PG — the aggregator UPSERTs patterns into core.learning_log
    (learning-aggregator.py → upsert_learning_pattern), so any other read
    source splits writer and reader. `log_path` (the legacy
    data/learning-log.md) is intentionally neither read nor written: the file
    stays on disk untouched; the parameter survives for call compatibility.
    PG unavailable → 0 patterns + loud WARN (a stale MD fallback would
    regenerate proposals from fossil signals).

    Skips:
        - rows targeting agent='전체' or 'ALL' (cross-cutting → not patchable here)
        - roster-mismatch rows — agent is not an agents/*.md stem: stderr WARN
          + loop-event emit, never a silent drop (Precondition Loud-Fail); the
          row moves to 'dormant' (_put_roster_dormant)
        - keyless rows — no primary metric key, so not eligible: stderr WARN +
          loop-event emit, never a silent drop

    live: False in a no-write cycle — a roster-mismatch row's move is logged only.

    Returns at most `limit` entries, tier-normalized to 'user-pending'.
    """
    if not HAS_PG_PATTERN_READ:
        sys.stderr.write(
            "[daemon-cycle] WARN: PG pattern intake unavailable (helper import "
            "failed) — 0 patterns this cycle; learning-log.md is not a fallback\n"
        )
        return []

    rows = _pg_read_pending_patterns()
    # Roster for intake-side agent validation. Empty set (glob failure) →
    # validation skipped (fail-open, no legitimate drop).
    roster = _agent_roster(agents_dir)
    # Day-truncated event_ts — same-day re-runs UPSERT the same
    # (event_ts, agent, eval_result) loop-event row instead of accumulating.
    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")

    patterns: list[Pattern] = []
    for row in rows:
        agent = row["agent"]
        # Skip cross-cutting "전체"/ALL — not actionable per agent file.
        if agent in {"전체", "ALL", "all", ""}:
            continue
        # signature = "<label>|<agent>" (aggregator UPSERT contract).
        signature = row["pattern_signature"]
        label = signature.rsplit("|", 1)[0]
        # Intake defense-in-depth — when the roster is known (glob succeeded), an
        # `agent` value that is not a real agents/*.md stem (e.g. a task_type
        # 'bug-fix' leaked into the column) cannot produce a landable patch →
        # WARN + loop event, then skip. roster empty (glob failed) → no
        # validation (fail-open).
        if roster and agent not in roster:
            # Bare↔prefixed alias resolution before the loud-fail skip — a row
            # keyed on the bare stem must not dead-end as roster-mismatch when
            # the real agents/<stem>.md exists under the canonical prefix.
            alias = _get_roster_alias(agent, roster)
            if alias is None:
                _warn_roster_mismatch(agent, row["pattern_signature"], event_ts)
                _put_roster_dormant(row["id"], live=live)
                continue
            agent = alias
        # After the roster check, so a roster-absent row still reports
        # roster-mismatch whether or not it carries a key.
        if not row.get("metric_key"):
            _warn_pattern_skip(
                agent,
                signature,
                event_ts,
                eval_result=NO_METRIC_KEY_EVAL,
                reason=NO_METRIC_KEY_REASON,
            )
            continue
        discovered = row["discovered_date"]
        patterns.append(
            Pattern(
                date=discovered.isoformat() if discovered else "",
                label=label,
                frequency=str(row["frequency"]),
                agent=agent,
                status=row["status"],
                tier=_TIER_USER_PENDING,
                raw_line=f"pg:learning_log:{row['id']}:{signature}",
                row_id=row["id"],
                metric_key=row.get("metric_key"),
            )
        )

    patterns.sort(key=lambda p: p.freq_int, reverse=True)
    return patterns[:limit]


def _warn_roster_mismatch(agent: str, signature: str, event_ts: str) -> None:
    """Roster-mismatch intake row → stderr WARN + loop-event emit, then skip.

    A dropped intake row must stay observable (Precondition Loud-Fail):
    eval_result='roster-mismatch' rows in core.autoagent_loop_events surface
    the drop to the monitor; the stderr line names the offending agent value
    for log-side triage.
    """
    sys.stderr.write(
        f"[daemon-cycle] WARN: intake roster mismatch — agent {agent!r} is not "
        f"an agents/*.md stem (signature: {signature[:80]!r}); pattern skipped, "
        "loop event emitted\n"
    )
    # Census class — one row per (day, agent, cause); no subject to adjudicate.
    _invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": agent[:64],  # varchar(64) guard — mirrors the aggregator
                "eval_result": "roster-mismatch",
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": None,
            },
        }
    )


def _put_roster_dormant(pattern_id: int, *, live: bool) -> None:
    """Move an off-roster intake row to 'dormant' so it stops re-entering intake.

    'dormant' is non-terminal: the aggregator's next passing pair returns it to
    'identified' only once its agent is on the agent registry, or while that
    registry is unreadable; an agent still off the roster is then moved again by
    the next writing cycle. A not-matched answer (row moved since the read, or a
    schema without the label) leaves the row in whatever status it holds.
    """
    if not live:
        sys.stderr.write(
            f"[daemon-cycle] roster mismatch (no-write cycle): learning_log "
            f"id={pattern_id} would move to dormant\n"
        )
        return
    result = _pg_put_learning_pattern_status(pattern_id, "dormant", ROSTER.MISMATCH_REASON)
    if result.outcome == TRANSITION_FAILED:
        sys.stderr.write(
            f"[daemon-cycle] WARN: roster mismatch — learning_log id={pattern_id} not "
            "moved to dormant: the call never completed, retried next cycle\n"
        )


def _resolve_agent_limit(limit: int | None) -> int:
    """Normalize the per-cycle agent cap — 0/negative/None → unlimited sentinel.

    Receives DEFAULT_PATTERN_LIMIT (=AUTOAGENT_AGENT_LIMIT env) or --limit. Only
    positive ints are treated as a ceiling; everything else → UNLIMITED_AGENTS.
    """
    if limit is None:
        return UNLIMITED_AGENTS
    if limit <= 0:
        return UNLIMITED_AGENTS
    return limit


# -- generation step 2: ask Haiku for a patch proposal ----------------------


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

# Quota-limit detection patterns. When the claude CLI exits non-zero, inspect
# (stderr + stdout) for budget / rate / usage ceiling signals. Match →
# parse_mode='quota-limit' (distinct from generic 'skipped') so run_cycle can
# surface haiku_status='skipped:quota-limit'. The quota check runs BEFORE
# _parse_haiku_response and short-circuits the retry.
_HAIKU_QUOTA_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Claude CLI session-cap message — "5-hour limit reached" / "Limit reached"
    re.compile(r"Limit\s+reached", re.IGNORECASE),
    # Claude CLI usage warning — "Usage ⚠ Limit" (Unicode warn sign variant)
    re.compile(r"Usage\s+.{0,3}\s*Limit", re.IGNORECASE),
    # NOTE: "Exceeded USD budget" is excluded here — a local --max-budget-usd
    # failure is a self-inflicted config error, not an external quota/rate cap,
    # so it routes to _detect_budget_too_low() (a quota false-positive once masked
    # a budget=0.005 bug).
    # Generic API quota signal — "quota exceeded" / "quota_exceeded"
    re.compile(r"quota[\s_-]*exceeded", re.IGNORECASE),
    # API rate-limit (anthropic 429 / openrouter throttle)
    re.compile(r"rate[\s_-]*limit", re.IGNORECASE),
    # Subscription cap message — "You're out of extra usage"
    re.compile(r"out\s+of\s+extra\s+usage", re.IGNORECASE),
    # CLI hint URL path — "/rate-limit-options" (explicit semantic intent)
    re.compile(r"/rate-limit-options", re.IGNORECASE),
    # tz-stamped reset notice — "resets ... (<IANA Region/City>)"
    re.compile(rf"\((?:{_IANA_TZ_REGIONS})/[A-Za-z0-9_+\-/]+\)", re.IGNORECASE),
)


def _detect_quota_limit(stderr: str, stdout: str) -> bool:
    """Return True iff the CLI output exhibits a quota-limit signature.

    Searches the concatenated (stderr + stdout) — quota messages appear in
    either stream depending on CLI version. Compiled patterns module-level
    avoid per-call recompile cost.
    """
    combined = (stderr or "") + "\n" + (stdout or "")
    return any(pat.search(combined) for pat in _HAIKU_QUOTA_PATTERNS)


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
    each break on. Content is preserved in full (whitespace runs collapse to a
    single space); nothing is truncated or dropped, so a multi-line rationale
    arrives as ONE legible record instead of several forgeable ones.

    Bounded, pure, no side effects. Scope limit, stated so it is not assumed
    wider: this guarantees one record per event. It does NOT address field
    confusion WITHIN a record — a rationale may still contain the text
    ``status=`` — which is tolerable while these records are read by humans and
    parsed by nothing.
    """
    # `value or ""` would fold a falsy non-None value (0, False) into the default,
    # dropping content the docstring above promises to preserve.
    text = " ".join(("" if value is None else str(value)).split())
    return text or default


# Transient-infra detection patterns. A non-zero CLI exit (or a timeout) whose
# output exhibits a TRANSIENT signature — Overloaded / HTTP 529 / connection reset
# / temporary unavailability — is an ephemeral infra blip (the fixed 04:30 KST run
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


def _capture_haiku_failure(
    *,
    agent: str,
    attempt: int,
    returncode: int | None,
    duration_ms: int | None,
    stderr: str,
    stdout: str,
) -> HaikuFailureEvidence:
    """Capture structured Haiku-failure evidence BEFORE the raw_response collapse.

    Returns the structured fields (decoded signal, bounded reachability probe,
    per-call untruncated log path) that the PatchProposal failure_* fields carry.
    Every side effect (network probe, log write) is FAIL-OPEN per LLM10 / Loud-
    Fail — an instrumentation error must NEVER raise or block the cycle. The
    caller supplies failure_class separately (the classify_failure_rationale
    taxonomy) so the in-cycle class stays the single SoT.

    The per-call log filename is <cycle_date>-<agent>-<attempt>.log and is NEVER
    overwritten across calls — it preserves the FULL untruncated stderr+stdout
    that the rationale's raw_response[:400] collapse destroys (the evidence whose
    absence made the 04:30 failures undiagnosable).
    """
    # Decode a signal-terminated subprocess (negative returncode → signal name)
    # so a SIGKILL/SIGTERM is told apart from an ordinary non-zero exit.
    signal_name = ""
    if returncode is not None and returncode < 0:
        try:
            signal_name = signal.Signals(-returncode).name
        except (ValueError, AttributeError):
            signal_name = f"signal-{-returncode}"

    probe_result = _probe_anthropic_reachable()

    cycle_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    log_path = HAIKU_FAILURE_LOG_DIR / f"{cycle_date}-{agent}-{attempt}.log"
    written_path = ""
    try:
        HAIKU_FAILURE_LOG_DIR.mkdir(parents=True, exist_ok=True)
        body = (
            f"cycle_date={cycle_date} agent={agent} attempt={attempt}\n"
            f"returncode={returncode} signal={signal_name or '-'} "
            f"duration_ms={duration_ms} probe={probe_result}\n"
            f"--- stderr ---\n{stderr or ''}\n"
            f"--- stdout ---\n{stdout or ''}\n"
        )
        log_path.write_text(body, encoding="utf-8")
        written_path = str(log_path)
    except OSError as exc:
        # Log-write failure is captured, NOT fatal (fail-open). The structured
        # fields below still survive in-process + in the cycle report JSON.
        sys.stderr.write(
            f"[daemon-cycle] haiku-failure-log write failed for "
            f"{agent} attempt={attempt}: {type(exc).__name__}: {str(exc)[:200]}\n"
        )

    return HaikuFailureEvidence(
        failure_returncode=returncode,
        failure_signal=signal_name,
        failure_duration_ms=duration_ms,
        failure_attempt=attempt,
        failure_probe_result=probe_result,
        failure_log_path=written_path,
    )


def _build_failure_proposal(
    *,
    target_file: Path,
    rationale: str,
    raw_response: str,
    parse_mode: str,
    attempt: int,
    duration_ms: int | None,
    completed: subprocess.CompletedProcess[str] | None,
) -> PatchProposal:
    """Build a failure PatchProposal with structured Loud-Fail evidence attached.

    Single boilerplate site for the 5 Haiku failure branches — captures the
    structured evidence (signal / duration / attempt / bounded probe / per-call
    untruncated log) and derives failure_class from classify_failure_rationale so
    the in-cycle class is the same single SoT the persisted-history de-conflation
    keys on. completed=None covers the timeout/CLI-missing early-exit paths.
    """
    evidence = _capture_haiku_failure(
        agent=target_file.stem,
        attempt=attempt,
        returncode=(completed.returncode if completed is not None else None),
        duration_ms=duration_ms,
        stderr=(completed.stderr if completed is not None else ""),
        stdout=(completed.stdout if completed is not None else ""),
    )
    return PatchProposal(
        target_file=str(target_file),
        rationale=rationale,
        proposed_diff="",
        touched_frontmatter=False,
        estimated_added_lines=0,
        raw_response=raw_response,
        parse_mode=parse_mode,
        failure_class=classify_failure_rationale(rationale),
        **asdict(evidence),
    )


KNOB_INVALID_RATIONALE_PREFIX = "invalid daemon-config knob:"


def _get_knob_errors(*roles: str) -> dict[str, str]:
    """Rejected tier knobs (key → reason) of the given roles, from the import-time load."""
    prefixes = tuple(f"{role}_" for role in roles)
    return {key: reason for key, reason in KNOB_ERRORS.items() if key.startswith(prefixes)}


def _get_knob_reason(knob_errors: dict[str, str]) -> str:
    """One-line reason naming every rejected knob — early-exit rationale + payload reason."""
    rejected = "; ".join(f"{key}={reason}" for key, reason in knob_errors.items())
    return flatten_log_field(f"{KNOB_INVALID_RATIONALE_PREFIX} {rejected}")


def _write_knob_fatal_lines(knob_errors: dict[str, str]) -> None:
    """One FATAL stderr line per rejected knob (Precondition Loud-Fail's second leg)."""
    for key, reason in knob_errors.items():
        sys.stderr.write(
            f"[daemon-cycle] FATAL: daemon-config.json {key}={flatten_log_field(reason)} "
            f"— fix it on the monitor Model Config screen (path={DAEMON_CONFIG_PATH})\n"
        )


def _get_tier_call(role: Literal["worker", "pre_verify"]) -> tuple[list[str], dict[str, str]]:
    """Extra argv + child env for one `claude -p` call, from that role's tier knobs.

    Unset knobs add nothing: the env stays today's, so an inherited
    CLAUDE_CODE_MAX_OUTPUT_TOKENS passes through unchanged. A set tier drops an
    inherited CLAUDE_CODE_EFFORT_LEVEL — the CLI ranks that env var above
    --effort, so the knob would otherwise lose silently.
    """
    knobs = TIER_KNOBS[role]
    # Allowlisted env (claude_call_sandbox): the CLI's auth/config/proxy vars
    # only, so a prompt-injected call has none of the daemon's other secrets.
    env = {**build_child_env(), "OTEL_METRICS_EXPORTER": "none"}
    # the held token (_hold_claude_oauth_token): added here and nowhere else
    if _CLAUDE_OAUTH_TOKEN and CLAUDE_OAUTH_TOKEN_ENV not in env:
        env[CLAUDE_OAUTH_TOKEN_ENV] = _CLAUDE_OAUTH_TOKEN
    tier_argv: list[str] = []
    if knobs.effort:
        tier_argv = ["--effort", knobs.effort]
        inherited = env.pop("CLAUDE_CODE_EFFORT_LEVEL", None)
        if inherited is not None:
            sys.stderr.write(
                "[daemon-cycle] WARN: dropping inherited CLAUDE_CODE_EFFORT_LEVEL="
                f"{flatten_log_field(inherited)} from the {role} call — it would "
                f"override daemon-config.json {role}_effort={knobs.effort}\n"
            )
    if knobs.max_output_tokens:
        env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = knobs.max_output_tokens
    return tier_argv, env


def _invoke_haiku_cli(
    *,
    prompt: str,
    claude_bin: str,
    timeout_sec: int,
) -> tuple[subprocess.CompletedProcess[str] | None, PatchProposal | None, int]:
    """Run one Haiku CLI invocation. Returns (completed, None, duration_ms) on
    success, or (None, error_proposal_partial, duration_ms) when an early-exit
    PatchProposal must be returned to the caller.

    `duration_ms` is the wall-clock call duration (perf_counter delta) measured
    around the SINGLE subprocess.run call site — captured for ALL paths (success,
    timeout, CLI-missing) so the failure boundary can record it.

    The `error_proposal_partial` is partial — caller fills `target_file` field
    based on its scope. Returned with empty target_file/parse_mode='skipped'.

    A rejected worker_* tier knob returns that early exit without a call — the
    path the _main gate never sees (the gap arbiter, run from the updater merge).
    """
    knob_errors = _get_knob_errors("worker")
    if knob_errors:
        _write_knob_fatal_lines(knob_errors)
        return None, PatchProposal(
            target_file="",
            rationale=_get_knob_reason(knob_errors),
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response="",
            parse_mode="skipped",
        ), 0
    tier_argv, env = _get_tier_call("worker")
    started = time.perf_counter()
    try:
        # Text-only call: no tools, no MCP, no user settings, empty owner-only
        # cwd (claude_call_sandbox) — the prompt embeds attacker-influenced text.
        with sandbox_cwd() as call_cwd:
            completed = subprocess.run(  # nosec — list form, no shell=True
                [
                    claude_bin,
                    "-p", prompt,
                    "--output-format", "text",
                    "--max-budget-usd", WORKER_MAX_BUDGET_USD,
                    "--model", WORKER_MODEL,
                    *SANDBOX_ARGV,
                    *tier_argv,
                ],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
                env=env,
                cwd=call_cwd,
            )
        duration_ms = int((time.perf_counter() - started) * 1000)
        return completed, None, duration_ms
    except subprocess.TimeoutExpired as exc:
        duration_ms = int((time.perf_counter() - started) * 1000)
        return None, PatchProposal(
            target_file="",
            rationale=f"{HAIKU_TIMEOUT_RATIONALE_PREFIX} {timeout_sec}s",
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response=str(exc)[:200],
            parse_mode="skipped",
        ), duration_ms
    except FileNotFoundError as exc:
        duration_ms = int((time.perf_counter() - started) * 1000)
        return None, PatchProposal(
            target_file="",
            rationale=f"claude CLI not found: {claude_bin}",
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response=str(exc)[:200],
            parse_mode="skipped",
        ), duration_ms


def generate_patch_proposal(
    pattern: Pattern,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    *,
    claude_bin: str = CLAUDE_BIN,
    timeout_sec: int = HAIKU_TIMEOUT_SEC,
    skip_haiku: bool = False,
) -> PatchProposal:
    """Invoke Haiku via `claude -p` to produce a patch proposal for `pattern.agent`.

    `skip_haiku=True` returns an empty proposal — useful for unit tests and when
    the cost guard or preflight has tripped.

    On first-attempt parse failure (parse_mode='failed'), retry ONCE with a
    strict header-emphasis suffix appended. Retry budget: 1 attempt — so the
    worst case is 5 patterns × 2 calls, each bounded by the per-call cap (the
    cap's value lives in the daemon-config SoT, not restated here).
    Idempotency: retry prompt body is identical except for the strict suffix
    (same PATTERN / AGENT FILE inputs → same expectations).
    """
    target_file = agents_dir / f"{pattern.agent}.md"
    if not target_file.exists():
        return PatchProposal(
            target_file=str(target_file),
            rationale=f"target agent file not found: {target_file.name}",
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response="",
            parse_mode="skipped",
        )

    if skip_haiku:
        return PatchProposal(
            target_file=str(target_file),
            rationale="skip_haiku=True (test/preflight)",
            proposed_diff="",
            touched_frontmatter=False,
            estimated_added_lines=0,
            raw_response="",
            parse_mode="skipped",
        )

    # Whole body: a head slice hides the editable regions the model must edit into.
    agent_text = target_file.read_text(encoding="utf-8")
    evidence_lines = _render_pattern_evidence(
        pattern, _fetch_pattern_evidence(pattern.agent)
    )

    base_prompt = _PROMPT_TEMPLATE.format(
        pattern_date=pattern.date,
        pattern_agent=pattern.agent,
        pattern_label=_neutralize_field(pattern.label),
        pattern_freq=pattern.frequency,
        pattern_evidence="\n".join(f"- {line}" for line in evidence_lines),
        agent_path=str(target_file),
        agent_excerpt=agent_text,
        agent_basename=target_file.name,
    )

    return _run_haiku_with_retry(
        base_prompt=base_prompt,
        target_file=target_file,
        label_hint=pattern.label,
        claude_bin=claude_bin,
        timeout_sec=timeout_sec,
    )


def generate_consolidated_proposal(
    agent: str,
    patterns: list[Pattern],
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    *,
    claude_bin: str = CLAUDE_BIN,
    timeout_sec: int = HAIKU_TIMEOUT_SEC,
    skip_haiku: bool = False,
) -> PatchProposal:
    """Author ONE consolidated multi-hunk proposal from all of an agent's signals.

    The per-TARGET (not per-PATTERN) core. `patterns` = all Patterns grouped for
    that agent (≥1). Single current-file snapshot diff → all hunks apply
    atomically via one `git apply` (no intra-run cascade).

    `skip_haiku=True` → empty proposal (test/preflight). The Haiku
    invoke+parse+retry core is shared with generate_patch_proposal via
    _run_haiku_with_retry.

    Args:
        agent: target agent.
        patterns: Pattern list grouped for that agent (≥1).
        agents_dir: agent .md directory.
        claude_bin / timeout_sec / skip_haiku: invoke options.

    Returns:
        PatchProposal — target_file = <agent>.md.
    """
    target_file = agents_dir / f"{agent}.md"
    if not target_file.exists():
        return _get_skipped_proposal(target_file, f"target agent file not found: {target_file.name}")
    if skip_haiku:
        return _get_skipped_proposal(target_file, "skip_haiku=True (test/preflight)")
    return _run_haiku_with_retry(
        base_prompt=_build_consolidated_prompt(agent, patterns, target_file),
        target_file=target_file,
        label_hint=patterns[0].label if patterns else agent,
        claude_bin=claude_bin,
        timeout_sec=timeout_sec,
    )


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


def _build_consolidated_prompt(agent: str, patterns: list[Pattern], target_file: Path) -> str:
    """The consolidated prompt: the agent's signals, its optimizer-side memory and its whole body."""
    # Whole body: a head slice hides the editable regions the model must edit into.
    agent_text = target_file.read_text(encoding="utf-8")
    signals_block = _render_signals_block(patterns, _fetch_pattern_evidence(agent))
    avoid_patterns_block = _get_avoid_patterns_block(agent)
    attempts = _fetch_prior_attempts(agent) or []
    return _CONSOLIDATED_PROMPT_TEMPLATE.format(
        pattern_agent=agent,
        signals_block=signals_block,
        avoid_patterns_block=avoid_patterns_block,
        prior_attempts_block=_get_prior_attempts_block(attempts),
        landed_history_block=_get_landed_history_block(agent, attempts),
        agent_path=str(target_file),
        agent_excerpt=agent_text,
        agent_basename=target_file.name,
    )


def _get_avoid_patterns_block(agent: str) -> str:
    """Optimizer-side memory (SkillOpt R2): this agent's known-bad diff shapes; PG-off or an
    empty history → "" → block omitted cleanly."""
    failures = _fetch_pre_verify_failures(agent)
    failures_body = _render_pre_verify_failures_block(failures) if failures else ""
    return (
        "diff types that previously failed pre_verify for this agent "
        "(patterns to avoid):\n" + failures_body + "\n"
        if failures_body
        else ""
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


def _get_landed_history_block(agent: str, attempts: list[PriorAttempt]) -> str:
    """Feedback half: what this agent landed with no ledger row; "" when nothing landed."""
    # SQL already drops trialled ids; this keeps one block per id whatever the reader returns
    attempted = {attempt.proposal_id for attempt in attempts}
    landed = [
        (label, diff)
        for proposal_id, label, diff in _fetch_landed_proposals(agent) or []
        if proposal_id not in attempted
    ]
    landed_body = _render_landed_history_block(landed)
    return (
        "rules that previously LANDED for this agent "
        "(already in the body — build on them, never re-propose them):\n"
        + landed_body
        + "\n"
        if landed_body
        else ""
    )


def _run_haiku_with_retry(
    *,
    base_prompt: str,
    target_file: Path,
    label_hint: str,
    claude_bin: str,
    timeout_sec: int,
) -> PatchProposal:
    """Shared Haiku invoke → parse → (on parse-fail) one strict-suffix retry core.

    Both generate_patch_proposal and generate_consolidated_proposal route through
    this helper, guaranteeing identical quota-limit / non-zero-exit / fuzzy /
    retried branch semantics.

    Two distinct retry mechanisms, by failure class:
      - TRANSIENT infra failure: bounded backoff retry loop on Attempt 1 — the
        transient check runs BEFORE the budget-too-low / quota branches so those
        real caps still short-circuit with NO retry. The loop splits by class:
          * TIMEOUT → exactly 2 attempts, the second at HAIKU_ESCALATED_TIMEOUT_SEC.
            Re-running an identical bound that already killed the call is futile,
            so the escalation doubles as the discriminator: completing at the
            longer bound was slow generation (escalated_timeout=True → an
            ':escalated' haiku_status suffix), timing out again is a true stall
            (parse_mode='timeout-stall' → haiku_status='skipped:timeout-stall').
          * OVERLOAD (529 / Overloaded / connection reset) → unchanged exponential
            ladder, MAX_TRANSIENT_RETRIES (3 attempts) → parse_mode=
            'transient-overload' → haiku_status='skipped:transient'.
      - parse failure (parse_mode='failed' after a clean returncode==0): one
        strict-suffix retry (Attempt 2), unchanged.
    """
    # -- Attempt 1 (+ bounded transient-overload retries) -------------------
    # Wrap the original-prompt invocation in a bounded retry loop. A TRANSIENT
    # infra failure (Overloaded / 529 / connection reset / timeout) is the only
    # class that retries here — it is ephemeral, so a short backoff often
    # recovers. Budget-too-low / quota are NOT transient (real caps), so they
    # fall through below with NO retry (re-calling is wasted spend, LLM10).
    # Bound: MAX_TRANSIENT_RETRIES (2 → 3 attempts total); each retry re-passes
    # --max-budget-usd so per-call USD spend stays CLI-bounded.
    completed: subprocess.CompletedProcess[str] | None = None
    early_exit: PatchProposal | None = None
    last_transient_raw: str = ""
    last_transient_was_timeout = False
    last_attempt = 0
    last_duration_ms = 0
    timeout_attempts = 0
    effective_timeout_sec = timeout_sec
    for attempt in range(MAX_TRANSIENT_RETRIES + 1):
        completed, early_exit, last_duration_ms = _invoke_haiku_cli(
            prompt=base_prompt, claude_bin=claude_bin, timeout_sec=effective_timeout_sec
        )
        last_attempt = attempt

        # A TimeoutExpired early-exit is treated as transient (an ephemeral
        # backend stall). FileNotFoundError (CLI missing) is NOT transient — its
        # rationale lacks the timeout prefix, so it falls through unchanged.
        is_timeout_transient = (
            early_exit is not None
            and early_exit.rationale.startswith(HAIKU_TIMEOUT_RATIONALE_PREFIX)
        )
        is_exit_transient = (
            early_exit is None
            and completed is not None
            and completed.returncode != 0
            and _detect_transient_overload(completed.stderr, completed.stdout)
        )

        if not (is_timeout_transient or is_exit_transient):
            break  # not a transient failure → leave the loop, handle below

        # Record this transient attempt so exhaustion can report it.
        last_transient_was_timeout = is_timeout_transient
        if is_timeout_transient:
            assert early_exit is not None
            last_transient_raw = early_exit.raw_response
        else:
            assert completed is not None
            last_transient_raw = (completed.stderr or completed.stdout or "")[:400]

        if is_timeout_transient and timeout_attempts >= 1:
            # The escalated attempt itself stalled → a TRUE stall, not slow
            # generation. Exhaust here: the discriminator already answered, so a
            # third identical attempt buys nothing (LLM10 bounded consumption).
            sys.stderr.write(
                f"[daemon-cycle] WARN: haiku true stall for {target_file.name} "
                f"(pattern={label_hint!r}) — base {timeout_sec}s + escalated "
                f"{effective_timeout_sec}s both timed out, giving up\n"
            )
            return _build_failure_proposal(
                target_file=target_file,
                rationale=(
                    f"{HAIKU_TIMEOUT_RATIONALE_PREFIX} {timeout_sec}s + escalated "
                    f"{effective_timeout_sec}s — true stall (escalated retry also "
                    "timed out)"
                ),
                raw_response=last_transient_raw,
                parse_mode="timeout-stall",
                attempt=attempt,
                duration_ms=last_duration_ms,
                completed=completed,
            )

        if attempt >= MAX_TRANSIENT_RETRIES:
            # Retries exhausted — surface a distinct transient-overload proposal
            # so run_cycle maps haiku_status='skipped:transient' (an infra blip,
            # NOT a genuinely empty/parse-failed output).
            #
            # Rationale-prefix preservation: when the exhausted class was a
            # TIMEOUT, the rationale MUST still begin with
            # HAIKU_TIMEOUT_RATIONALE_PREFIX so the unchanged chronic-timeout
            # back-off counter (consecutive_timeout_count) still recognizes the
            # persisted row. A non-timeout transient (529 / Overloaded / reset)
            # carries the transient-overload rationale (no prefix collision).
            sys.stderr.write(
                f"[daemon-cycle] WARN: haiku transient overload for "
                f"{target_file.name} (pattern={label_hint!r}) — "
                f"{MAX_TRANSIENT_RETRIES} retries exhausted, giving up\n"
            )
            if last_transient_was_timeout:
                exhausted_rationale = (
                    f"{HAIKU_TIMEOUT_RATIONALE_PREFIX} {timeout_sec}s "
                    f"(transient — {MAX_TRANSIENT_RETRIES + 1} attempts exhausted)"
                )
            else:
                exhausted_rationale = (
                    "haiku transient overload — "
                    f"{MAX_TRANSIENT_RETRIES + 1} attempts exhausted "
                    "(Overloaded / 529 / network blip); not retried further"
                )
            return _build_failure_proposal(
                target_file=target_file,
                rationale=exhausted_rationale,
                raw_response=last_transient_raw,
                parse_mode="transient-overload",
                attempt=attempt,
                duration_ms=last_duration_ms,
                completed=completed,
            )

        # Backoff before the next attempt — class-aware, re-decided each attempt.
        # Overload → exponential 2s ladder (spreads off the 04:30 overload window).
        # Timeout → flat band, since the stall already consumed the whole timeout_sec.
        # Not sticky — a mixed timeout→overload ladder keeps overload fast.
        # Timeout-class worst case: base 180s + flat 45s wait + escalated 300s
        # = ~525s wall clock, then the chronic-streak skip caps the repeat.
        if is_timeout_transient:
            # One escalation per call, MONOTONIC — a slow generation needs the
            # longer bound on every remaining attempt, including a mixed
            # timeout → overload tail.
            timeout_attempts = 1
            effective_timeout_sec = HAIKU_ESCALATED_TIMEOUT_SEC
            base = _TRANSIENT_TIMEOUT_BACKOFF_SEC
        else:
            base = _TRANSIENT_BACKOFF_BASE_SEC * (2 ** attempt)
        backoff = base + random.uniform(0.0, _TRANSIENT_BACKOFF_JITTER_SEC)
        sys.stderr.write(
            f"[daemon-cycle] WARN: haiku transient overload for "
            f"{target_file.name} (attempt {attempt + 1}/"
            f"{MAX_TRANSIENT_RETRIES + 1}) — retrying in {backoff:.1f}s\n"
        )
        time.sleep(backoff)

    if early_exit is not None:
        # Non-transient early-exit (CLI not found, or a non-transient timeout that
        # cannot occur here). Fix target_file field which _invoke_haiku_cli left
        # blank, and attach structured evidence (completed is None on this path —
        # there is no returncode/stream to capture, so the evidence carries the
        # duration + bounded probe + class only).
        return _build_failure_proposal(
            target_file=target_file,
            rationale=early_exit.rationale,
            raw_response=early_exit.raw_response,
            parse_mode=early_exit.parse_mode,
            attempt=last_attempt,
            duration_ms=last_duration_ms,
            completed=None,
        )

    assert completed is not None  # narrowed by early_exit branch above
    if completed.returncode != 0:
        # Detect AUTH/401 failure FIRST (before budget/quota/generic). The
        # launchd 04:30 non-interactive session cannot refresh an expired
        # Keychain OAuth token → "API Error: 401 Invalid authentication
        # credentials". This is INFRA (credential), NOT a usage/quota cap —
        # routing it to quota mislabels the cost-guard chip as a spending
        # warning. parse_mode='auth-failure' → haiku_status='skipped:auth'.
        # No retry: a 401 already broke the transient loop above
        # (is_exit_transient=False), and re-calling an expired credential is
        # futile. The precision-constrained patterns never steal a quota signal.
        if _detect_auth_failure(completed.stderr, completed.stdout):
            return _build_failure_proposal(
                target_file=target_file,
                rationale=(
                    f"haiku auth failure (401/credential) "
                    f"(returncode={completed.returncode})"
                ),
                raw_response=(completed.stderr or completed.stdout or "")[:400],
                parse_mode="auth-failure",
                attempt=last_attempt,
                duration_ms=last_duration_ms,
                completed=completed,
            )
        # Detect local budget-config failure (before quota). A local
        # --max-budget-usd ceiling miss is a self-inflicted config error, not
        # external quota → parse_mode='budget-too-low' → haiku_status=
        # 'skipped:budget-too-low'. Retry skipped — re-calling a config bug is futile.
        if _detect_budget_too_low(completed.stderr, completed.stdout):
            return _build_failure_proposal(
                target_file=target_file,
                rationale=(
                    f"local --max-budget-usd ceiling too low "
                    f"(WORKER_MAX_BUDGET_USD={WORKER_MAX_BUDGET_USD}, "
                    f"returncode={completed.returncode}); NOT an external quota cap"
                ),
                raw_response=(completed.stderr or completed.stdout or "")[:400],
                parse_mode="budget-too-low",
                attempt=last_attempt,
                duration_ms=last_duration_ms,
                completed=completed,
            )
        # Split quota-limit from generic exit error.
        # Quota detected → distinct parse_mode='quota-limit' so run_cycle
        # surfaces haiku_status='skipped:quota-limit' (monitor #improvement
        # dashboard can flag exhausted budget vs. generic CLI failure).
        # Retry skipped — pointless to re-invoke when budget exhausted.
        is_quota = _detect_quota_limit(completed.stderr, completed.stdout)
        if is_quota:
            return _build_failure_proposal(
                target_file=target_file,
                rationale=(
                    f"haiku quota limit detected "
                    f"(returncode={completed.returncode})"
                ),
                raw_response=(completed.stderr or completed.stdout or "")[:400],
                parse_mode="quota-limit",
                attempt=last_attempt,
                duration_ms=last_duration_ms,
                completed=completed,
            )
        return _build_failure_proposal(
            target_file=target_file,
            rationale=f"haiku non-zero exit {completed.returncode}",
            raw_response=(completed.stderr or completed.stdout or "")[:400],
            parse_mode="skipped",
            attempt=last_attempt,
            duration_ms=last_duration_ms,
            completed=completed,
        )

    first_proposal = _parse_haiku_response(completed.stdout, target_file)

    # Happy path — strict or fuzzy parsed clean.
    if first_proposal.parse_mode in ("strict", "fuzzy"):
        # Attach the successful call's wall clock; _parse_haiku_response never sees it.
        # An escalated attempt that parses clean = slow generation, not a stall —
        # recorded on the orthogonal flag so strict-vs-fuzzy still reaches the
        # payload (haiku_status='ok:escalated' / 'ok:fuzzy-parsed:escalated').
        return replace(
            first_proposal,
            escalated_timeout=bool(timeout_attempts),
            generation_duration_ms=last_duration_ms,
        )

    # -- Attempt 2: retry with strict header suffix ------------------------
    # Triggered ONLY on parse_mode='failed' — fuzzy + strict both missed.
    sys.stderr.write(
        f"[daemon-cycle] WARN: first Haiku response unparseable for "
        f"{target_file.name} (signal={label_hint!r}) — retrying with "
        f"strict header suffix\n"
    )
    retry_prompt = base_prompt + _HAIKU_STRICT_RETRY_SUFFIX
    retry_completed, retry_early_exit, retry_duration_ms = _invoke_haiku_cli(
        prompt=retry_prompt, claude_bin=claude_bin, timeout_sec=effective_timeout_sec
    )
    if retry_early_exit is not None or retry_completed is None:
        # Retry crashed (timeout / CLI not found) — keep first failure record.
        return first_proposal
    if retry_completed.returncode != 0:
        # Retry non-zero exit — preserve first attempt's failure trail.
        return first_proposal

    retry_proposal = _parse_haiku_response(retry_completed.stdout, target_file)

    # If retry parsed cleanly, prefer retry result with explicit 'retried' tag
    # (NOT 'strict') — caller (run_cycle) detects this via parse_mode and
    # records haiku_status='ok:retried'. Per C2: no silent coerce.
    # The retry inherits the ladder's bound (effective_timeout_sec), so it also
    # inherits the escalation fact — otherwise an escalated-bound retry reads as
    # a normal-bound one.
    if retry_proposal.parse_mode in ("strict", "fuzzy"):
        return PatchProposal(
            target_file=retry_proposal.target_file,
            rationale=retry_proposal.rationale,
            proposed_diff=retry_proposal.proposed_diff,
            touched_frontmatter=retry_proposal.touched_frontmatter,
            estimated_added_lines=retry_proposal.estimated_added_lines,
            estimated_removed_lines=retry_proposal.estimated_removed_lines,
            raw_response=retry_proposal.raw_response,
            parse_mode="retried",
            escalated_timeout=bool(timeout_attempts),
            generation_duration_ms=retry_duration_ms,
        )

    # Both attempts failed — return first failure (already logged by
    # _parse_haiku_response → _log_haiku_parse_failure).
    return first_proposal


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


def _render_signals_block(
    patterns: list[Pattern], evidence: dict[str, PatternEvidence] | None
) -> str:
    """OBSERVED LEARNING SIGNALS block — one date/frequency/label line per signal, then
    its evidence lines indented beneath it."""
    if not patterns:
        return "(no patterns flagged)"
    lines: list[str] = []
    for i, p in enumerate(patterns, start=1):
        lines.append(
            f"{i}. [{p.date}] freq={p.frequency} — {_neutralize_field(p.label)}"
        )
        lines.extend(f"   {line}" for line in _render_pattern_evidence(p, evidence))
    return "\n".join(lines)


# Stamped on every proposal row; bump whenever the generation prompt's input set changes.
GENERATOR_INPUT_VERSION = "gen-inputs-2"

# Triggering spawns listed per pattern, newest first; the rest are counted.
MACHINE_FACTS_SPAWN_LIMIT = 10


def _fetch_pattern_evidence(agent: str) -> dict[str, PatternEvidence] | None:
    """The agent's per-key evidence over today's pair windows; None = unavailable.

    Fail-open like the pre-verify memory: intake already failed closed on the floor, and
    a missing evidence read only thins the prompt.
    """
    if not HAS_PG_PATTERN_READ:
        return None
    windows = get_pair_windows(_get_utc_now())
    # judged at the day anchor, the instant the intake re-check judged the floor at
    return _pg_read_pattern_evidence(agent, windows, windows.end)


def _render_pattern_evidence(
    pattern: Pattern, evidence: dict[str, PatternEvidence] | None
) -> list[str]:
    """Metric key, confirmation rate vs the floor-half baseline, then the triggering
    spawns' machine facts — every value through _neutralize_field (LLM01)."""
    key_line = f"metric key: {_neutralize_field(str(pattern.metric_key))}"
    found = None if evidence is None else evidence.get(pattern.metric_key or "")
    if found is None:
        return [key_line, f"evidence: {_neutralize_field('unavailable')}"]
    confirmation, baseline = found.floor.confirmation, found.floor.baseline
    confirmation_rate = _neutralize_field(
        f"{confirmation.events}/{confirmation.spawns}"
    )
    baseline_rate = _neutralize_field(f"{baseline.events}/{baseline.spawns}")
    lines = [
        key_line,
        f"confirmation rate: {confirmation_rate}"
        f" vs floor-half baseline rate: {baseline_rate}",
        "machine facts of the triggering spawns"
        " (metric events in the confirmation window): "
        f"{_neutralize_field(str(len(found.triggering)))}",
    ]
    listed = found.triggering[:MACHINE_FACTS_SPAWN_LIMIT]
    lines.extend(_render_machine_facts(spawn) for spawn in listed)
    omitted = len(found.triggering) - len(listed)
    if omitted:
        lines.append(f"more not listed: {_neutralize_field(str(omitted))}")
    return lines


def _render_machine_facts(spawn: TriggeringSpawn) -> str:
    tool_use = (
        "unrecorded" if spawn.tool_use_actual is None else str(spawn.tool_use_actual)
    )
    attribution = ",".join(spawn.attribution_sources) or "none recorded"
    return (
        f"spawn: overage_rows={_neutralize_field(str(spawn.overage_rows))}"
        f" attribution_source={_neutralize_field(attribution)}"
        f" verified_fail={_neutralize_field(str(spawn.verified_fail_rows))}"
        f" tool_use_actual={_neutralize_field(tool_use)}"
    )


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

# -- Diff normalization -----------------------------------------------------
#
# Background:
#   Raw Haiku output carries markdown fences (```diff / ```) and may omit
#   unified-diff headers (--- a/path / +++ b/path / @@ -L,N +L,N @@), which
#   makes `git apply --check` return rc=128 ("No valid patches in input")
#   and funnels the patch into the pending-resolver target_drift bucket.
#   Normalization below repairs the diff before it reaches `git apply`.
#
# Strategy (hybrid — strip fences + server-side difflib reconstruction):
#   1) Strip ```diff / ``` markdown fences (LLM keeps emitting them despite
#      the "no fences" instruction in the prompt).
#   2) If the stripped body is already a valid unified diff (has --- and +++
#      headers + at least one @@ hunk), keep it as-is.
#   3) Otherwise, treat the body as a fragment of context+'+' lines:
#        - Find an anchor by matching the first context line against the
#          target file; compute real line numbers.
#        - Emit synthetic --- / +++ / @@ headers + the body.
#        - If no anchor found, fall back to a difflib-generated patch that
#          appends to the end of the last <!-- EDITABLE:END --> region (or
#          EOF) — always produces a syntactically valid unified diff.
#   4) Validate the final output with `git apply --check`; on rc=128 (parser
#      reject), log a WARN to stderr and return the original raw text so the
#      pending-resolver still records target_drift instead of vacuous-zero.

_FENCE_OPEN_RE = re.compile(r"^\s*```(?:diff|patch|unified|udiff)?\s*$", re.MULTILINE)
_FENCE_CLOSE_RE = re.compile(r"^\s*```\s*$", re.MULTILINE)
_UNIFIED_HEADER_RE = re.compile(r"^---\s+[ab]/.+$", re.MULTILINE)
_UNIFIED_HUNK_RE = re.compile(r"^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@", re.MULTILINE)
# Capturing variant — group(start_old, len_old, start_new, len_new, trailer).
# Trailer = optional `@@ section heading` suffix git emits after the second @@.
_UNIFIED_HUNK_CAPTURE_RE = re.compile(
    r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$"
)


def _strip_markdown_fences(raw: str) -> str:
    """Drop any ```diff / ``` opening + closing fences from LLM output.

    Tolerates: lone opening fence, lone closing fence, paired fences, fences
    indented by whitespace, fences with optional language tag (diff/patch/
    unified/udiff). Removes the fence LINES entirely (not just the backticks)
    so subsequent parsing sees clean diff content.
    """
    if "```" not in raw:
        return raw
    text = _FENCE_OPEN_RE.sub("", raw)
    text = _FENCE_CLOSE_RE.sub("", text)
    # Collapse the extra blank lines the substitution left behind.
    return re.sub(r"\n{3,}", "\n\n", text).strip("\n") + "\n"


def _has_unified_diff_headers(text: str) -> bool:
    """True iff `text` has both --- a/+++ b/ headers AND at least one @@ hunk."""
    if not text:
        return False
    has_minus = bool(_UNIFIED_HEADER_RE.search(text))
    # +++ shares the same line pattern shape — check separately to avoid false +
    has_plus = bool(re.search(r"^\+\+\+\s+[ab]/.+$", text, re.MULTILINE))
    has_hunk = bool(_UNIFIED_HUNK_RE.search(text))
    return has_minus and has_plus and has_hunk


def _recount_hunk_header(diff_text: str) -> str:
    """Recompute every `@@ -a,b +c,d @@` length from the actual hunk body.

    LLM-authored diffs systematically miscount the hunk lengths (b/d), yielding
    `git apply` rc=128 parser-reject. This helper walks each hunk and rewrites
    b = (context + removed) line count, d = (context + added) line count —
    leaving start offsets (a, c) and the body bytes untouched. The start offsets
    are NOT re-derived here (they depend on file position, not body shape);
    count-only repair is the in-place fix for the dominant corruption mode.
    Start-offset drift is handled by the full difflib re-derivation against the
    current file.

    Line classification per hunk body — the ``_get_diff_line_kinds`` body reading,
    so the counts agree with what ``git apply --recount`` applies:
      - '-' prefix  → removed  → counts toward old (b) only, ``--- `` included
      - '+' prefix  → added    → counts toward new (d) only, ``+++ `` included
      - any other line → context → counts toward BOTH old (b) and new (d)
      - the next ``@@ `` or ``diff --git `` line ends the current hunk body; any other
        ``@@``-prefixed line is a prefix-less body line, as git's ``recount_diff`` ends a
        body at ``@@ `` and at no other ``@@``-prefixed line
      - '\\ No newline at end of file' markers are ignored (not a content line)

    FU-3 reuses this helper to re-stamp difflib output defensively.

    Returns the diff with corrected headers; idempotent on already-correct input.
    Non-hunk text (preamble, file headers) is preserved verbatim.
    """
    if not diff_text:
        return diff_text

    lines = _get_diff_lines(diff_text, keepends=True)
    kinds = _get_diff_line_kinds(diff_text)
    out: list[str] = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        m = _UNIFIED_HUNK_CAPTURE_RE.match(line.rstrip("\n"))
        if m is None:
            out.append(line)
            i += 1
            continue

        start_old, _, start_new, _, trailer = m.groups()
        j = i + 1
        while j < n and not lines[j].startswith(("@@ ", "diff --git ")):
            j += 1
        body = lines[i + 1 : j]

        old_count = 0
        new_count = 0
        for kind, bl in kinds[i + 1 : j]:
            if bl.startswith("\\"):
                # "\ No newline at end of file" — not a content line.
                continue
            if kind == "added":
                new_count += 1
            elif kind == "removed":
                old_count += 1
            else:
                # ' ' context OR a prefix-less line difflib never emits but the
                # LLM sometimes does — count as context (both sides).
                old_count += 1
                new_count += 1

        eol = "\n" if line.endswith("\n") else ""
        out.append(
            f"@@ -{start_old},{old_count} +{start_new},{new_count} @@{trailer}{eol}"
        )
        out.extend(body)
        i = j

    return "".join(out)


def _stamp_implied_lengths(diff_text: str) -> str:
    """Expand `@@ -a +c @@` shorthand to `@@ -a,1 +c,1 @@` without touching body.

    Used only by `_unified_diff_counts_valid` to compare apples-to-apples: git's
    single-line shorthand is semantically len=1, so the validity check must not
    flag it as a mismatch against a recomputed explicit form.
    """
    if not diff_text:
        return diff_text
    out: list[str] = []
    for line in _get_diff_lines(diff_text, keepends=True):
        m = _UNIFIED_HUNK_CAPTURE_RE.match(line.rstrip("\n"))
        if m is None:
            out.append(line)
            continue
        start_old, len_old, start_new, len_new, trailer = m.groups()
        len_old = len_old if len_old is not None else "1"
        len_new = len_new if len_new is not None else "1"
        eol = "\n" if line.endswith("\n") else ""
        out.append(
            f"@@ -{start_old},{len_old} +{start_new},{len_new} @@{trailer}{eol}"
        )
    return "".join(out)


def _unified_diff_counts_valid(diff_text: str) -> bool:
    """True iff every `@@ -a,b +c,d @@` count matches its hunk body.

    F2 gate companion to `_recount_hunk_header`: a pure predicate that reports
    whether the stored counts already agree with the body, so the caller can
    distinguish "already correct" from "repaired". Single-line hunks that omit
    the `,len` form (git's `@@ -1 +1 @@` shorthand) imply len=1 — expanded on
    both sides before comparison so shorthand never reads as a mismatch.
    """
    if not diff_text:
        return True
    # Expand shorthand on the original, then compare against the body-recomputed
    # form (also shorthand-expanded since _recount_hunk_header emits explicit
    # `,len`). Equality ⟺ stored counts already agree with the body.
    original_expanded = _stamp_implied_lengths(diff_text)
    recomputed = _recount_hunk_header(original_expanded)
    return original_expanded == recomputed


def _split_fragment_lines(body: str) -> tuple[list[str], list[str], list[str]]:
    """Partition a diff fragment body into (context, added, removed) lines.

    - Added / removed lines: the '+' / '-' body lines of `_get_diff_line_kinds`.
    - Context lines: start with single space OR are plain text lines (no prefix).
    - File header pairs and '@@' lines are dropped.

    Returns raw line content WITH prefix preserved — caller decides how to use.
    """
    context: list[str] = []
    added: list[str] = []
    removed: list[str] = []
    for kind, raw_line in _get_diff_line_kinds(body):
        if kind in ("header", "hunk"):
            continue
        if kind == "added":
            added.append(raw_line)
        elif kind == "removed":
            removed.append(raw_line)
        elif raw_line.startswith(" "):
            context.append(raw_line)
        elif raw_line.strip() == "":
            # Blank line = legitimate context (file blank line).
            context.append(" ")
        else:
            # Plain text without prefix — treat as context (LLM forgot space).
            context.append(" " + raw_line)
    return context, added, removed


def _diff_is_replace_shape(diff_text: str) -> bool:
    """True iff the fragment carries BOTH added and removed lines.

    The REPLACE shape is the one the add-only rebuilders convert into a silent
    append: the removals bind to a throwaway and the rebuild uses the added lines
    alone, so the subtraction lands as an absence nobody reads. A pure-add rebuild
    is lossless and a pure-removal diff already rejects visibly at generation, so
    neither is refused — this predicate is the single SoT for that boundary.
    """
    _context, added, removed = _split_fragment_lines(diff_text)
    return bool(added) and bool(removed)


def _warn_removal_refusal(*, site: str, target_file: Path, removed_count: int) -> None:
    """Loud-fail line for a refused add-only rebuild — countable, not inferable.

    Emitted in the file's established stderr shape so a refusal shows up in the
    daemon log as its own record rather than as a missing append.
    """
    sys.stderr.write(
        f"[daemon-cycle] REMOVAL REFUSAL: {site} would rebuild "
        f"{target_file.name} from added lines only, discarding {removed_count} "
        f"removed line(s) — refusing (stored empty)\n"
    )


def _find_anchor_line(target_lines: list[str], context_lines: list[str]) -> int | None:
    """Locate the 1-indexed line number in target_lines where context anchors.

    Uses the FIRST non-empty context line as the anchor needle. Returns None
    if the needle isn't found (or matches >1 location, which is ambiguous).
    """
    needle: str | None = None
    for ctx in context_lines:
        stripped = ctx[1:] if ctx.startswith(" ") else ctx
        if stripped.strip():
            needle = stripped.rstrip("\n")
            break
    if needle is None:
        return None
    matches: list[int] = []
    for idx, line in enumerate(target_lines, start=1):
        if line.rstrip("\n") == needle:
            matches.append(idx)
    # Unique match required — multiple anchors = ambiguous → fall back.
    if len(matches) == 1:
        return matches[0]
    return None


def _normalize_to_unified_diff(raw_diff: str, target_file: Path) -> str:
    """Convert LLM-emitted diff (possibly fenced/fragmentary) to a valid patch.

    Strategy:
      1. Strip markdown fences.
      2. Headers present → F2 count gate: validate @@ counts; repair in-place
         via `_recount_hunk_header` when they disagree with the body (the LLM
         systematically miscounts), else pass through. Never returns a diff
         with known-wrong counts (the rc=128 root cause pre-F2).
      3. Parse fragment → try anchor-based header synthesis.
      4. Anchor failed → synthesize a difflib append-to-EOF patch (always valid).

    Failure mode: if `target_file` doesn't exist on disk, return the stripped
    text unchanged + a stderr WARN (preserves backwards-compat; validation
    layer will catch broken output later).
    """
    if not raw_diff.strip():
        return ""

    stripped = _strip_markdown_fences(raw_diff)

    if _has_unified_diff_headers(stripped):
        trimmed = stripped.rstrip() + "\n"
        # Presence of headers does not imply correctness — the dominant
        # corruption is wrong @@ lengths. Validate; repair in-place when the
        # stored counts disagree with the body.
        if _unified_diff_counts_valid(trimmed):
            return trimmed
        repaired = _recount_hunk_header(trimmed)
        sys.stderr.write(
            f"[daemon-cycle] F2: repaired wrong @@ counts for "
            f"{target_file.name} — headers present but hunk lengths "
            f"disagreed with body (recomputed from line content)\n"
        )
        return repaired

    if not target_file.exists():
        sys.stderr.write(
            f"[daemon-cycle] WARN: cannot normalize diff — target missing: "
            f"{target_file.name}\n"
        )
        return stripped

    try:
        target_text = target_file.read_text(encoding="utf-8")
    except OSError as exc:
        sys.stderr.write(
            f"[daemon-cycle] WARN: cannot read target for diff normalization: "
            f"{target_file.name}: {exc}\n"
        )
        return stripped

    target_lines = target_text.splitlines(keepends=True)
    rel_name = target_file.name

    context_lines, added_lines, removed_lines = _split_fragment_lines(stripped)

    # Anchor-based synthesis path — constrained to EDITABLE regions. The
    # synthetic builder only yields a guard-passing (verdict=ok) hunk when its
    # anchor + trailing context land inside an editable region. A uniquely-matched
    # anchor OUTSIDE every region (the dev-front.md:49 fossil class) is
    # RE-ANCHORED onto a safe in-region content line; a region-less file falls
    # through to the EOF append (which the apply-time guard legitimately rejects).
    spans = _editable_spans(target_lines)
    synthetic_anchor: int | None = None
    if added_lines and not removed_lines:
        synthetic_anchor = _resolve_in_region_anchor(target_lines, context_lines, spans)
    if synthetic_anchor is not None:
        return _build_synthetic_diff_at_anchor(
            rel_name=rel_name,
            target_lines=target_lines,
            anchor_idx=synthetic_anchor,
            context_lines=context_lines,
            added_lines=added_lines,
        )

    # Fallback: difflib append-to-EOF (or last EDITABLE:END region). A REPLACE
    # fragment cannot go through it — the builder takes added lines only, so the
    # removal would land as a silent append instead of a subtraction.
    if added_lines and removed_lines:
        _warn_removal_refusal(
            site="normalization fallback",
            target_file=target_file,
            removed_count=len(removed_lines),
        )
        return ""
    return _build_difflib_append_diff(
        rel_name=rel_name,
        target_lines=target_lines,
        added_lines=added_lines,
    )


def _build_synthetic_diff_at_anchor(
    *,
    rel_name: str,
    target_lines: list[str],
    anchor_idx: int,  # 1-indexed
    context_lines: list[str],
    added_lines: list[str],
) -> str:
    """Build a unified-diff with proper @@ headers using the located anchor.

    Layout:
        --- a/<rel_name>
        +++ b/<rel_name>
        @@ -<anchor>,<ctx_count> +<anchor>,<ctx_count+added_count> @@
         <context lines verbatim from target>
        +<added line 1>
        +<added line 2>

    Context lines after the anchor are pulled FROM THE FILE (not from the LLM),
    so byte-for-byte match against `git apply --check` is guaranteed. We use a
    single anchor line of context before AND after to keep the hunk minimal.
    """
    ctx_before_count = 1  # the anchor line itself
    ctx_after_count = 1 if anchor_idx < len(target_lines) else 0
    old_count = ctx_before_count + ctx_after_count
    new_count = old_count + len(added_lines)

    body: list[str] = []
    # Anchor line (1-indexed → 0-indexed slice).
    body.append(" " + target_lines[anchor_idx - 1].rstrip("\n"))
    # Insert added lines (strip the '+' if doubled; ensure single '+').
    for line in added_lines:
        # `line` already starts with '+'; preserve as-is.
        body.append(line.rstrip("\n"))
    # Trailing context line (if available).
    if ctx_after_count:
        body.append(" " + target_lines[anchor_idx].rstrip("\n"))

    header = (
        f"--- a/{rel_name}\n"
        f"+++ b/{rel_name}\n"
        f"@@ -{anchor_idx},{old_count} +{anchor_idx},{new_count} @@\n"
    )
    return header + "\n".join(body) + "\n"


def _editable_spans(target_lines: list[str]) -> list[tuple[int, int]]:
    """Return [(begin_idx, end_idx)] 1-indexed marker line numbers per region.

    Each tuple pairs an `<!-- EDITABLE:BEGIN -->` marker line with the NEXT
    `<!-- EDITABLE:END -->` marker (document order). The CONTENT of a region is
    the lines strictly between them (begin_idx+1 .. end_idx-1) — the marker
    lines themselves are NOT in-region, matching the apply-side landing-zone
    guard (`daemon-apply.sh` `_editable_regions`, which slices the text BETWEEN
    the markers). An unpaired trailing BEGIN is ignored (no region), and a
    second BEGIN before its END is folded into the open region (guard parity).
    """
    begin_tag = "<!-- EDITABLE:BEGIN -->"
    end_tag = "<!-- EDITABLE:END -->"
    spans: list[tuple[int, int]] = []
    begin: int | None = None
    for idx, line in enumerate(target_lines, start=1):
        if begin is None and begin_tag in line:
            begin = idx
        elif begin is not None and end_tag in line:
            spans.append((begin, idx))
            begin = None
    return spans


def _anchor_in_editable_region(anchor_idx: int, spans: list[tuple[int, int]]) -> bool:
    """Whether a 1-indexed line sits strictly inside any editable region.

    A line ON a marker line (begin_idx or end_idx) is NOT in-region — only the
    content lines between the markers count, mirroring the apply-side guard.
    """
    return any(begin < anchor_idx < end for begin, end in spans)


_MD_HEADING_RE = re.compile(r"^#{1,6}\s")


def _heading_level(line: str) -> int:
    """Markdown ATX heading level (1-6), or 0 when the line is not a heading."""
    if not _MD_HEADING_RE.match(line):
        return 0
    return len(line) - len(line.lstrip("#"))


# -- Removal evidence gate --------------------------------------------------
# The loop may only delete a line it can POINT AT. Every declared removal must
# match exactly one line of the target, that line must sit inside an editable
# region, and it must not be a protected line. Anything else — no match, several
# matches, out of region, protected — rejects the WHOLE diff: partial application
# of a replace is the failure this gate exists to design out.
#
# An addition defect is visible in the file; a removal defect is an absence
# nobody reads, on a loop that writes live bodies unattended — so every
# ambiguous input refuses rather than admits.

# Opt-in for LIVE removal. Read at CALL time, not captured as an import-time
# constant like the tuning knobs above: the apply path invokes this module per
# patch, so a call-time read lets an operator arm and disarm the capability
# without a daemon restart.
REMOVAL_LIVE_ENV = "AUTOAGENT_REMOVAL_LIVE"

REMOVAL_VERDICT_OK = "ok"
REMOVAL_VERDICT_NO_REMOVAL = "no_removal"          # nothing declared, nothing implied
REMOVAL_VERDICT_NO_MATCH = "no_match"
REMOVAL_VERDICT_MULTIPLE_MATCH = "multiple_match"
REMOVAL_VERDICT_OUT_OF_REGION = "out_of_region"
REMOVAL_VERDICT_PROTECTED = "protected"
REMOVAL_VERDICT_AMBIGUOUS = "ambiguous_removal_set"
REMOVAL_VERDICT_UNREADABLE = "unreadable"


class RemovalEvidence(NamedTuple):
    """Verdict of the evidence rule plus the removal set it was derived from."""

    ok: bool
    verdict: str
    declared: tuple[str, ...]
    detail: str


def get_removal_live() -> bool:
    """Whether LIVE removal is armed (default OFF — dry-run reports only)."""
    return os.environ.get(REMOVAL_LIVE_ENV, "").strip().lower() in {"1", "true", "yes"}


def _get_declared_removals(diff_text: str) -> tuple[tuple[str, ...], bool]:
    """Removal set declared by a stored diff, plus whether it LOOKS removal-bearing.

    Enumerated from the RAW hunk lines — every line after an `@@` header — so the
    two removals that matter most here are members: a deleted frontmatter
    delimiter (`---` → the diff line `----`) and a deleted `-- `-prefixed line
    (→ `--- `). The file header is recognised only in the pre-hunk preamble.

    The second element is the AMBIGUITY probe: a diff whose preamble carries a
    removal-shaped line while no hunk exists to declare it (a header-less
    fragment) is removal-bearing with an EMPTY declared set — unreadable intent,
    which the caller refuses rather than admits.
    """
    declared: list[str] = []
    preamble_removal = False
    in_hunk = False
    for raw in _get_diff_lines(diff_text):
        if raw.startswith("@@"):
            in_hunk = True
            continue
        if not in_hunk:
            # Pre-hunk preamble: `--- a/x` / `+++ b/x` / `diff --git` / `index`
            # are headers; anything else starting with '-' is a stray removal
            # the hunk enumeration below can never see.
            if raw.startswith(("--- ", "+++ ", "diff --git", "index ")):
                continue
            if raw.startswith("-"):
                preamble_removal = True
            continue
        if raw.startswith("diff --git"):
            in_hunk = False  # next file's preamble
            continue
        if raw.startswith("-"):
            declared.append(raw[1:])
    return tuple(declared), preamble_removal or bool(declared)


def _get_protected_kind(line: str) -> str | None:
    """Name the protected class of a line, or None when it is ordinary content.

    Every member here is structure the body's readers depend on: deleting one is
    not an edit but a change to what the later guards can still reason about. The
    blank member is protected because a blank line carries no identity — it can
    never be evidenced as "exactly one" anything.

    The leading `> ...` header quote block is deliberately NOT a member: every
    one of its lines sits above the body's first EDITABLE:BEGIN marker, so the
    region rule below already refuses their removal, and a `> `-prefixed member
    would over-reach onto the ordinary prose blockquotes bodies use throughout.
    """
    body = line.rstrip("\n")
    if not body.strip():
        return "blank"
    if body.strip() == "---":
        return "frontmatter-delimiter"
    if "<!-- EDITABLE:BEGIN -->" in body or "<!-- EDITABLE:END -->" in body:
        return "region-marker"
    if _heading_level(body) > 0:
        return "heading"
    return None


def verify_removal_evidence(diff_text: str, target_text: str) -> RemovalEvidence:
    """Does this diff's removal set satisfy the evidence rule?

    The declared set is derived HERE, from the stored diff about to be applied —
    never transported from the generation side. One source of truth that cannot
    desync from what lands, and it covers the majority path: a removal that never
    entered the repair path at all.
    """
    declared, removal_bearing = _get_declared_removals(diff_text)
    if not removal_bearing:
        return RemovalEvidence(True, REMOVAL_VERDICT_NO_REMOVAL, (), "")
    if not declared:
        return RemovalEvidence(
            False,
            REMOVAL_VERDICT_AMBIGUOUS,
            (),
            "diff carries removal-shaped lines but declares an empty removal set",
        )
    if not target_text:
        return RemovalEvidence(
            False, REMOVAL_VERDICT_UNREADABLE, declared, "target body empty or unreadable"
        )

    target_lines = _get_diff_lines(target_text)
    spans = _editable_spans(target_lines)
    for removed in declared:
        protected = _get_protected_kind(removed)
        if protected is not None:
            return RemovalEvidence(
                False, REMOVAL_VERDICT_PROTECTED, declared, f"{protected}: {removed[:60]}"
            )
        hits = [idx for idx, line in enumerate(target_lines, start=1) if line == removed]
        if not hits:
            return RemovalEvidence(
                False, REMOVAL_VERDICT_NO_MATCH, declared, removed[:60]
            )
        if len(hits) > 1:
            return RemovalEvidence(
                False,
                REMOVAL_VERDICT_MULTIPLE_MATCH,
                declared,
                f"{len(hits)} matches: {removed[:60]}",
            )
        if not _anchor_in_editable_region(hits[0], spans):
            return RemovalEvidence(
                False,
                REMOVAL_VERDICT_OUT_OF_REGION,
                declared,
                f"line {hits[0]}: {removed[:60]}",
            )
    return RemovalEvidence(True, REMOVAL_VERDICT_OK, declared, "")


def _emit_removal_evidence(diff_text: str, target_file: Path) -> int:
    """CLI arm: print `verdict<TAB>live<TAB>count` then one declared line each.

    Line-oriented rather than JSON because the apply script consumes it directly:
    a removal line can never contain a newline, so the framing is unambiguous and
    the shell needs no parser. A read failure is reported as the UNREADABLE
    verdict rather than raised — the caller fails closed on it either way.
    """
    try:
        target_text = target_file.read_bytes().decode("utf-8")
    except OSError as exc:
        evidence = RemovalEvidence(
            False, REMOVAL_VERDICT_UNREADABLE, (), f"{type(exc).__name__}"
        )
    else:
        evidence = verify_removal_evidence(diff_text, target_text)
    live = "1" if get_removal_live() else "0"
    sys.stdout.write(f"{evidence.verdict}\t{live}\t{len(evidence.declared)}\n")
    for line in evidence.declared:
        sys.stdout.write(line + "\n")
    if evidence.detail:
        sys.stderr.write(
            f"[daemon-cycle] removal evidence {evidence.verdict} "
            f"({target_file.name}): {evidence.detail}\n"
        )
    return 0


def _is_gfm_table_delimiter(line: str) -> bool:
    """Whether a line is a GFM table delimiter row (`| --- | :-: |`, `|---|`).

    Requires a pipe so a thematic break (`---`) or setext underline is NOT
    misread as a table; requires a dash so a plain pipe-bearing data row is not.
    """
    stripped = line.strip()
    if "-" not in stripped or "|" not in stripped:
        return False
    return all(ch in "|-: \t" for ch in stripped)


def _gfm_table_line_set(target_lines: list[str]) -> set[int]:
    """1-indexed line numbers that form a GFM table block (header+delimiter+rows).

    A regenerated diff must never insert a non-pipe line BETWEEN two of these
    rows — that splits the table (the qa-code-reviewer.md RC1 corruption: a
    re-anchor landed on the Error Recovery table interior). A block is anchored
    on a delimiter row whose immediately-preceding line is a pipe-bearing header,
    and extends through the contiguous run of pipe-bearing data rows below it.
    """
    table_lines: set[int] = set()
    n = len(target_lines)
    for i in range(1, n):  # a delimiter cannot be the first line (needs a header)
        if not _is_gfm_table_delimiter(target_lines[i].rstrip("\n")):
            continue
        header = target_lines[i - 1].rstrip("\n")
        if "|" not in header or not header.strip():
            continue  # a delimiter with no pipe-bearing header above is not a table
        table_lines.add(i)      # 1-indexed header   = (i-1)+1
        table_lines.add(i + 1)  # 1-indexed delimiter = i+1
        for j in range(i + 1, n):  # 0-indexed data rows below the delimiter
            row = target_lines[j].rstrip("\n")
            if not row.strip() or "|" not in row:
                break  # a blank / non-pipe line terminates the table block
            table_lines.add(j + 1)
    return table_lines


def _splits_gfm_table(anchor: int, table_lines: set[int]) -> bool:
    """Whether a post-`anchor` insertion point splits a GFM table block.

    True when both the 1-indexed `anchor` line and its successor are table rows —
    landing a synthetic-diff insertion there breaks the table (qa-code-reviewer.md
    RC1). Shared by `_safe_reanchor_candidate` and `_resolve_in_region_anchor`.
    """
    return anchor in table_lines and (anchor + 1) in table_lines


def _safe_reanchor_candidate(
    anchor: int,
    target_lines: list[str],
    spans: list[tuple[int, int]],
    table_lines: set[int],
) -> bool:
    """Whether a 1-indexed line is a SAFE synthetic-diff anchor.

    Safe = a non-blank content line whose post-anchor insertion point neither
    SPLITS a GFM table block (both `anchor` and its successor are table rows) nor
    drags an out-of-region trailing-context line into the hunk. A blank trailing
    context (guard-skipped) or EOF (no trailing context emitted) is also safe.
    """
    n = len(target_lines)
    if anchor < 1 or anchor > n:
        return False
    if not target_lines[anchor - 1].strip():
        return False  # need a non-blank needle for git apply to land
    # NEVER land inside a GFM table — an insertion whose split point sits between
    # two table rows breaks the table (qa-code-reviewer.md RC1).
    if _splits_gfm_table(anchor, table_lines):
        return False
    if anchor >= n:
        return True  # last file line → no trailing context emitted
    trailing = target_lines[anchor]  # 0-indexed anchor = (anchor+1)th line
    if not trailing.strip():
        return True  # blank trailing context is skipped by the guard
    return _anchor_in_editable_region(anchor + 1, spans)


def _enclosing_heading_index(target_lines: list[str], anchor_idx: int) -> int | None:
    """1-indexed line of the nearest markdown heading at or before `anchor_idx`."""
    start = min(anchor_idx, len(target_lines))
    for idx in range(start, 0, -1):
        if _MD_HEADING_RE.match(target_lines[idx - 1]):
            return idx
    return None


def _section_end_index(target_lines: list[str], heading_idx: int) -> int:
    """1-indexed line before the NEXT heading of level <= the section's, else EOF."""
    level = _heading_level(target_lines[heading_idx - 1])
    n = len(target_lines)
    for idx in range(heading_idx + 1, n + 1):
        lvl = _heading_level(target_lines[idx - 1])
        if lvl and lvl <= level:
            return idx - 1
    return n


def _intended_section_heading_anchor(
    target_lines: list[str],
    spans: list[tuple[int, int]],
    intended_anchor: int | None,
    table_lines: set[int],
) -> int | None:
    """Re-target the editable region of the section that OWNS `intended_anchor`.

    The original (out-of-region) anchor identifies the section the proposal MEANT
    to edit; the deterministic last-region fall-back instead flattened EVERY such
    proposal into the file's final editable region (the qa-code-reviewer.md RC1
    misclassify into Error Recovery). When that section exposes its own editable
    region, anchor at its FIRST safe content line so the regenerated diff lands in
    the intended section. Returns None when there is no intended anchor / no owning
    region / no safe content line — the caller then runs the last-region fall-back.
    """
    if intended_anchor is None:
        return None
    heading_idx = _enclosing_heading_index(target_lines, intended_anchor)
    if heading_idx is None:
        return None
    section_end = _section_end_index(target_lines, heading_idx)
    for begin, end in spans:  # document order: the section's own region opens first
        if heading_idx < begin <= section_end:
            for anchor in range(begin + 1, end):  # content lines, top-down
                if _safe_reanchor_candidate(anchor, target_lines, spans, table_lines):
                    return anchor
            return None  # the owning region exposes no safe content line
    return None


def _reanchor_index(
    target_lines: list[str],
    spans: list[tuple[int, int]],
    intended_anchor: int | None = None,
    table_lines: set[int] | None = None,
) -> int | None:
    """Pick a 1-indexed in-region content line safe for synthetic-diff anchoring.

    The synthetic builder (`_build_synthetic_diff_at_anchor`) emits the anchor
    line as leading context AND the FOLLOWING file line as trailing context. The
    apply-time landing-zone guard rejects a hunk (`out_of_region`) when ANY
    context line the file contains sits outside every editable region — so a
    naive re-anchor onto a region's LAST content line fails: its trailing
    context is the `<!-- EDITABLE:END -->` marker (on-disk, out-of-region).
    This is the exact reason the difflib-append fallback was empirically refused
    in review (its n=3 trailing context dragged in the END marker). A "safe"
    anchor is therefore a non-blank content line whose trailing context is also
    in-region (or blank, which the guard skips, or absent at EOF) AND whose
    insertion point does not split a GFM table block (RC1).

    Resolution order:
      1. PREFER the editable region of the section that owns `intended_anchor` so
         the regenerated diff re-targets its INTENDED section (Absolute-Rules-like)
         rather than being flattened into the file's last editable region.
      2. Fall back to the LAST region, latest content line first (mirrors
         `_build_difflib_append_diff`'s append-near-the-end placement) — TABLE-AWARE:
         a table-interior line is skipped, NEVER selected.
      3. No safe non-table in-region anchor → None: the caller falls through to a
         guard-rejected landing rather than silently splitting a table.
    """
    if table_lines is None:
        table_lines = _gfm_table_line_set(target_lines)
    heading_anchor = _intended_section_heading_anchor(
        target_lines, spans, intended_anchor, table_lines
    )
    if heading_anchor is not None:
        return heading_anchor
    for begin, end in reversed(spans):
        # Content lines are (begin+1 .. end-1) 1-indexed; prefer the latest.
        for anchor in range(end - 1, begin, -1):
            if _safe_reanchor_candidate(anchor, target_lines, spans, table_lines):
                return anchor
    return None


def _resolve_in_region_anchor(
    target_lines: list[str],
    context_lines: list[str],
    spans: list[tuple[int, int]],
) -> int | None:
    """Resolve a 1-indexed synthetic anchor constrained to an editable region.

    Shared by `_normalize_to_unified_diff` and `_rederive_diff_against_file`:
    locate the context anchor, keep it when it already sits inside an editable
    region (and does not split a GFM table), otherwise re-anchor onto a safe
    in-region, non-table content line — preferring the intended section. Returns
    None when no anchor resolves or the file exposes no editable region — the
    caller then falls through to the difflib-append fallback. The `added_lines` /
    `removed_lines` admission guards stay at the call site (they differ per site).
    """
    anchor = _find_anchor_line(target_lines, context_lines) if context_lines else None
    if anchor is None or not spans:
        return None
    # Keep an in-region anchor ONLY when its insertion point does not split a GFM
    # table; a table-interior anchor (even in-region) is re-anchored so the
    # regenerated diff never lands between two table rows (RC1).
    table_lines = _gfm_table_line_set(target_lines)
    splits_table = _splits_gfm_table(anchor, table_lines)
    if _anchor_in_editable_region(anchor, spans) and not splits_table:
        return anchor
    return _reanchor_index(
        target_lines, spans, intended_anchor=anchor, table_lines=table_lines
    )


def _find_last_editable_end(target_lines: list[str]) -> int | None:
    """Return the 1-indexed line number of the LAST <!-- EDITABLE:END --> tag.

    Used as the safest deterministic insertion point — agents define these
    regions explicitly to mark mutation-safe zones.
    """
    last: int | None = None
    needle = "<!-- EDITABLE:END -->"
    for idx, line in enumerate(target_lines, start=1):
        if needle in line:
            last = idx
    return last


def _build_difflib_append_diff(
    *,
    rel_name: str,
    target_lines: list[str],
    added_lines: list[str],
) -> str:
    """Construct a syntactically-valid unified diff via difflib.

    Inserts `added_lines` either:
      - Just BEFORE the last <!-- EDITABLE:END --> tag (preserves agent's
        editable-region convention), OR
      - At end of file if no such tag exists.

    difflib.unified_diff guarantees correct @@ line numbers and context, so
    the result is always parseable by `git apply --check` (rc=0 or rc=1, but
    never rc=128 parser-reject).

    If `added_lines` is empty, returns "" (caller already filtered, but be safe).
    """
    if not added_lines:
        return ""

    # Strip the '+' prefix; we're constructing the AFTER state, not a diff.
    addition_text_lines = [line[1:] if line.startswith("+") else line for line in added_lines]
    # Ensure each addition ends with a newline (matches splitlines(keepends=True) shape).
    addition_text_lines = [
        (line if line.endswith("\n") else line + "\n") for line in addition_text_lines
    ]

    insertion_point = _find_last_editable_end(target_lines)
    if insertion_point is None:
        # Append to EOF.
        before = target_lines
        after = target_lines + addition_text_lines
    else:
        # Insert BEFORE the EDITABLE:END line (so the new content stays inside
        # the editable region).
        before = target_lines
        after = (
            target_lines[: insertion_point - 1]
            + addition_text_lines
            + target_lines[insertion_point - 1 :]
        )

    diff_iter = difflib.unified_diff(
        before,
        after,
        fromfile=f"a/{rel_name}",
        tofile=f"b/{rel_name}",
        n=3,
        lineterm="\n",
    )
    return "".join(diff_iter)


# git apply --check rc=1 stderr fragments that mean "header path did not
# resolve to a real file" (the GA-monorepo prefix-mismatch class), as opposed
# to a genuine "patch content conflicts with the on-disk file" rejection.
# Matching the apply stage's GIT_ROOT + --directory keeps these distinguishable:
# a path miss is a HARD reject (the diff can NEVER apply), whereas a content
# conflict is still a parseable diff the downstream gate may repair/rebuild.
_GIT_FILE_NOT_FOUND_RE = re.compile(
    r"no such file or directory"
    r"|does not exist in index"
    r"|new file .* depends on old contents",
    re.IGNORECASE,
)


def _resolve_apply_git_scope(agents_dir: Path) -> tuple[str, str]:
    """Mirror daemon-apply.sh's GIT_ROOT + --directory resolution.

    The apply stage runs `git -C <GIT_ROOT> apply --directory=<dir>` where
    GIT_ROOT is the worktree toplevel and <dir> is AGENTS_DIR's path relative to
    it (the GA monorepo: root=~/.glass-atrium, dir=agents). The cycle gate MUST
    validate against the SAME scope or it green-lights diffs the apply rejects.

    Returns (git_root, apply_directory):
      - GA monorepo → ("~/.glass-atrium", "agents")
      - standalone repo / --agents-dir / Bats (AGENTS_DIR IS the toplevel) →
        (str(agents_dir), "") — empty directory == byte-identical legacy scope.

    Production short-circuits on the env overrides (daemon-cycle.sh always
    exports AUTOAGENT_GIT_ROOT / _GIT_PATHSPEC), so the `git rev-parse` fallback
    runs only when env is unset (standalone repo / Bats / direct invocation) —
    not in the hot per-diff gate path. On any git failure, falls back to
    (str(agents_dir), "") — the legacy whole-dir behavior.
    """
    env_root = os.environ.get("AUTOAGENT_GIT_ROOT", "").strip()
    if env_root:
        env_pathspec = os.environ.get("AUTOAGENT_GIT_PATHSPEC", "").strip()
        return (env_root, env_pathspec.rstrip("/"))
    agents_dir_str = str(agents_dir)
    try:
        out = {
            flag: subprocess.run(  # nosec — list form, no shell=True
                ["git", "-C", agents_dir_str, "rev-parse", flag],
                capture_output=True, text=True, check=False, timeout=15,
            )
            for flag in ("--show-toplevel", "--show-prefix")
        }
    except (OSError, subprocess.TimeoutExpired):
        return (agents_dir_str, "")
    root = (out["--show-toplevel"].stdout or "").strip()
    if not root:
        # Not a git repo (or git missing) → legacy whole-dir scope.
        return (agents_dir_str, "")
    return (root, (out["--show-prefix"].stdout or "").strip().rstrip("/"))


def _validate_unified_diff(
    diff_text: str,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> tuple[bool, str]:
    """Run `git apply --check` against the diff; report parseability.

    Runs against the SAME GIT_ROOT + `--directory` the apply stage uses (via
    `_resolve_apply_git_scope`), so the gate reflects apply reality — a bare-
    basename diff header (GA monorepo migration) resolves to <root>/agents/<f>
    exactly as `daemon-apply.sh` resolves it, instead of the old bare
    `~/.claude/agents` scope that masked the path-prefix bug.

    Returns (is_parseable, stderr_excerpt).
      - rc=0   → clean apply possible → True
      - rc=1, file-not-found (path miss) → HARD reject → False
      - rc=1, genuine content conflict (file drift) → True (still parseable)
      - rc=128 → "No valid patches in input" → False (parser reject)
      - other  → treat as parseable but log
    """
    if not diff_text.strip():
        return (False, "empty diff")
    # Ensure trailing newline (git apply prerequisite — also enforced by resolver).
    payload = diff_text if diff_text.endswith("\n") else diff_text + "\n"
    git_root, apply_dir = _resolve_apply_git_scope(agents_dir)
    cmd = ["git", "-C", git_root, "apply", "--check"]
    if apply_dir:
        cmd.append(f"--directory={apply_dir}")
    fd, tmp_path = tempfile.mkstemp(prefix="daemon-validate-", suffix=".diff")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                [*cmd, tmp_path],
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return (False, f"subprocess failure: {type(exc).__name__}: {exc}")
        stderr_excerpt = (result.stderr or "")[:240].strip()
        if result.returncode == 128:
            return (False, stderr_excerpt)
        # rc=1 splits two ways: a path-resolution miss (header target absent
        # under the apply scope — the prefix-mismatch class) is a HARD reject
        # (the diff can never apply), but a genuine content conflict stays
        # parseable so the downstream gate may recount/rebuild it.
        if result.returncode == 1 and _GIT_FILE_NOT_FOUND_RE.search(
            result.stderr or ""
        ):
            return (False, stderr_excerpt)
        return (True, stderr_excerpt)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _diff_header_target_basename(diff: str) -> str | None:
    """Return the basename declared by the diff's first ``+++`` line, or None.

    None is returned when the diff carries no ``+++`` line (a header-less
    append-only fragment asserts no target file — valid by construction). A line
    that is the new side of a header pair is read by ``_get_header_path``. Any
    other ``+++`` line takes the raw reading (prefix-stripped, cut at a tab), so a
    header-less fragment carrying one still fails the gate's basename match.
    """
    new_header_texts = {
        idx + 1: new_text for idx, _old_text, new_text in _get_diff_header_pairs(diff)
    }
    for idx, line in enumerate(_get_diff_lines(diff)):
        if not line.startswith("+++"):
            continue
        if idx in new_header_texts:
            path = _get_header_path(new_header_texts[idx], "b/")
        else:
            path = line[3:].strip().split("\t", 1)[0].strip()
            path = path[2:] if path.startswith(("a/", "b/")) else path
        return path.rsplit("/", 1)[-1] if path else None
    return None


def _get_foreign_header_basename(diff: str, name: str) -> str | None:
    """A declared target other than ``name`` — the first ``+++`` line's, else a later header pair's."""
    first = _diff_header_target_basename(diff)
    if first is not None and first != name:
        return first
    for _idx, _old_text, new_text in _get_diff_header_pairs(diff):
        path = _get_header_path(new_text, "b/")
        basename = path.rsplit("/", 1)[-1] if path else None
        if basename is not None and basename != name:
            return basename
    return None


def _diff_deletes_file(diff: str) -> bool:
    """True iff any header pair's new path is ``/dev/null`` — a whole-file delete."""
    return any(
        new_text.split("\t", 1)[0] == "/dev/null"
        for _idx, _old_text, new_text in _get_diff_header_pairs(diff)
    )


# Git extended-header lines a single-agent-body text edit never carries. Each one
# makes `git apply` do something the textual gates below cannot see: replace a
# file wholesale from a binary blob, rename or copy another file over a target,
# create a new file, or change modes. Matched at column 0 only: inside a hunk
# every line starts with ' ', '+', '-' or '\\', so body text cannot trip it.
_FORBIDDEN_DIFF_HEADER_PREFIXES: tuple[str, ...] = (
    "GIT binary patch",
    "Binary files ",
    "literal ",
    "delta ",
    "rename from",
    "rename to",
    "rename old",
    "rename new",
    "copy from",
    "copy to",
    "new file mode",
    "deleted file mode",
    "old mode",
    "new mode",
    "similarity index",
    "dissimilarity index",
)

# `git apply --summary` lines that announce a structural change (create, delete,
# rename, copy, mode change). A plain content edit prints none.
_FORBIDDEN_SUMMARY_PREFIXES: tuple[str, ...] = (
    "create mode", "delete mode", "rename ", "copy ", "mode change",
)


def _get_diff_shape_violation(diff: str, target_name: str) -> str | None:
    """Why ``diff`` is not a plain text edit of ``target_name`` alone, else None.

    Two independent checks, both required to pass:

    1. Textual: no column-0 git extended-header line (binary, rename, copy,
       create, delete, mode). Paths are left to git's own reading below and to
       the basename gate (``_get_foreign_header_basename``), which tells a
       header from a hunk line that merely starts with dashes.
    2. Git's own reading: ``git apply --numstat --summary`` must list exactly one
       path, with numeric (non-binary) counts, basename ``target_name``, and no
       structural summary line. The diff is read as written and, when that
       fails to parse, with ``--recount`` as the apply step reads it. A diff
       neither reading can parse is not a violation here — the applicability
       gate owns parseability and its repair ladder.
    """
    for line in diff.splitlines():
        if line.startswith(_FORBIDDEN_DIFF_HEADER_PREFIXES):
            return f"extended git header {line[:40]!r}"
    payload = diff if diff.endswith("\n") else diff + "\n"
    # Read the diff as written first, then the way the apply reads it: the apply
    # step runs `git apply --recount`, which repairs hunk counts a plain parse
    # rejects. Without the second reading a diff with wrong counts gets no shape
    # verdict here and is then applied, to whatever path git finds in it.
    result = None
    for extra in ((), ("--recount",)):
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                ["git", "apply", *extra, "--numstat", "--summary", "-"],
                input=payload,
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return f"git apply --numstat failed to run: {type(exc).__name__}"
        if result.returncode == 0:
            break
    if result is None or result.returncode != 0:
        return None
    paths: list[str] = []
    for line in result.stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith(_FORBIDDEN_SUMMARY_PREFIXES):
            return f"git reports a structural change {stripped[:60]!r}"
        fields = line.split("\t")
        if len(fields) == 3:
            added, removed, path = fields
            if not (added.isdigit() and removed.isdigit()):
                return f"git reports a binary change to {path!r}"
            paths.append(path)
    if len(paths) > 1:
        return f"diff touches {len(paths)} files"
    # An empty path (a quoted-empty header) names no file; the basename gate's
    # quoted-path correction rewrites it onto the target before storage.
    if paths and paths[0] and paths[0].rsplit("/", 1)[-1] != target_name:
        return f"git reports the diff touches {paths[0]!r}"
    return None


def _gate_validated_diff(
    diff: str,
    target_file: Path,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> str:
    """F2 GATE: return a parseable diff or "" (reject) — never a broken one.

    Promotes the former WARN-only `_validate_unified_diff` call to a repair-or-
    reject gate. Pipeline (loud-fail at every step — no silent swallow):

      1. `git apply --check` passes (rc != 128) → return diff unchanged.
      2. rc=128 → recompute @@ counts via `_recount_hunk_header`, re-check.
         Repair succeeded → return repaired diff (logs what was repaired).
      3. Repair still rc=128 AND target on disk → rebuild from scratch against
         the CURRENT file via the difflib append builder (always-parseable),
         re-check. Success → return rebuilt diff.
      4. All paths exhausted → log the final stderr excerpt + return "" so the
         caller stores an EMPTY diff (caught downstream as nothing-to-apply)
         rather than a known-broken one that funnels to rc=128 on every drain.

    Before step 1 a diff whose header pair names ``/dev/null`` as the new path is
    rejected: no agent-body proposal legitimately deletes its own file.

    Step 3 refuses a REPLACE diff outright: its builder takes added lines only,
    so rebuilding one drops the removal silently.

    C2 constraint: every branch emits a stderr line; nothing is dropped silently.

    `agents_dir` is the applicability-check seam — it resolves the git scope the
    inner `_validate_unified_diff` calls run under, so a test can point the gate
    at a temporary work tree instead of the live install. The module default
    keeps production callers unchanged.
    """
    if not diff.strip():
        return diff

    if _diff_deletes_file(diff):
        sys.stderr.write(
            f"[daemon-cycle] F2 GATE: diff header deletes a file ('+++ /dev/null') "
            f"for proposal target {target_file.name!r} — an agent-body proposal "
            f"never deletes its file, rejected (stored empty)\n"
        )
        return ""

    # Basename-match assertion — every '+++' header declares a file the diff
    # targets. If one basename diverges from target_file, `git apply` (run under
    # GIT_ROOT with --directory path resolution) could land the diff on ANOTHER
    # agent body; the apply-side before-image/verify (bound to target_file) would
    # neither catch nor restore that wrong-file mutation. Reject BEFORE any
    # repair/apply. A header-less fragment (None) asserts no target → passes.
    declared = _get_foreign_header_basename(diff, target_file.name)
    if declared is not None:
        sys.stderr.write(
            f"[daemon-cycle] F2 GATE: diff '+++' header targets {declared!r} but "
            f"proposal target is {target_file.name!r} — wrong-file diff rejected "
            f"(stored empty)\n"
        )
        return ""

    # Shape assertion — a plain text edit of target_file and nothing else. The
    # basename check below reads only '---'/'+++' pairs; binary, rename, copy,
    # create and mode sections carry no such pair yet still make `git apply`
    # rewrite or create OTHER files, outside every editable-region check.
    violation = _get_diff_shape_violation(diff, target_file.name)
    if violation is not None:
        sys.stderr.write(
            f"[daemon-cycle] F2 GATE: diff is not a plain text edit of "
            f"{target_file.name!r} ({flatten_log_field(violation)}) — rejected "
            f"(stored empty)\n"
        )
        return ""

    parseable, stderr_excerpt = _validate_unified_diff(diff, agents_dir)
    if parseable:
        return diff

    # Step 2 — count repair.
    repaired = _recount_hunk_header(diff)
    if repaired != diff:
        re_parseable, re_stderr = _validate_unified_diff(repaired, agents_dir)
        if re_parseable:
            sys.stderr.write(
                f"[daemon-cycle] F2 GATE: recount-repaired diff now passes "
                f"git apply --check for {target_file.name}\n"
            )
            return repaired
        stderr_excerpt = re_stderr

    # Step 3 — full rebuild against the current file (added-only lines).
    if target_file.exists():
        try:
            target_lines = target_file.read_text(encoding="utf-8").splitlines(
                keepends=True
            )
        except OSError as exc:
            sys.stderr.write(
                f"[daemon-cycle] F2 GATE: cannot read target for rebuild "
                f"{target_file.name}: {exc} — rejecting diff\n"
            )
            return ""
        _, added_lines, removed_lines = _split_fragment_lines(diff)
        if added_lines and removed_lines:
            _warn_removal_refusal(
                site="F2 GATE rebuild",
                target_file=target_file,
                removed_count=len(removed_lines),
            )
            return ""
        if added_lines:
            rebuilt = _build_difflib_append_diff(
                rel_name=target_file.name,
                target_lines=target_lines,
                added_lines=added_lines,
            )
            rb_parseable, rb_stderr = _validate_unified_diff(rebuilt, agents_dir)
            if rb_parseable:
                sys.stderr.write(
                    f"[daemon-cycle] F2 GATE: rebuilt diff from current file "
                    f"for {target_file.name} (counts unrecoverable in-place)\n"
                )
                return rebuilt
            stderr_excerpt = rb_stderr

    # Step 4 — reject (store empty, never broken).
    sys.stderr.write(
        f"[daemon-cycle] F2 GATE: diff unrepairable for {target_file.name} "
        f"— rejecting (stored empty) — last stderr={stderr_excerpt!r}\n"
    )
    return ""


def _log_haiku_parse_failure(
    *,
    target_agent: str,
    target_file: str,
    pattern_label: str,
    raw_response: str,
    parse_failure_reason: str,
    reports_dir: Path = DEFAULT_REPORTS_DIR,
) -> None:
    """Append parse-failure observability record to autoagent-haiku-debug JSONL.

    When `_parse_haiku_response` enters the failed branch (strict + fuzzy both
    miss), capture raw stdout for post-mortem analysis. Truncates raw_response
    to 4000 chars.

    Daemon flow MUST NOT be blocked by logging failure → IOError is captured +
    emitted as stderr WARN, NOT raised.
    """
    try:
        reports_dir.mkdir(parents=True, exist_ok=True)
    except (OSError, IOError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] WARN: cannot create haiku-debug dir "
            f"{reports_dir}: {exc}\n"
        )
        return

    now = datetime.now(timezone.utc)
    cycle_date = now.strftime("%Y-%m-%d")
    log_path = reports_dir / f"autoagent-haiku-debug-{cycle_date}.jsonl"
    payload: dict[str, str] = {
        "ts": now.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "cycle_date": cycle_date,
        "target_agent": target_agent,
        "target_file": target_file,
        "pattern_label": pattern_label,
        "raw_response_first_4000_chars": raw_response[:4000],
        "parse_failure_reason": parse_failure_reason,
    }
    try:
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except (OSError, IOError) as exc:
        # C2: silent ignore but stderr-trace — never raise into daemon flow.
        sys.stderr.write(
            f"[daemon-cycle] WARN: haiku-debug log write failed "
            f"({log_path}): {exc}\n"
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


def _parse_haiku_response(stdout: str, target_file: Path) -> PatchProposal:
    """Parse Haiku's structured response — be forgiving but report failures.

    The DIFF section is passed through `_normalize_to_unified_diff` before
    storage, which:
      - Strips ```diff / ``` markdown fences the LLM keeps emitting,
      - Detects whether the LLM-emitted body is already a valid unified diff,
      - Otherwise synthesizes proper --- / +++ / @@ headers via anchor-matching
        or difflib append-to-EOF.
    This eliminates the rc=128 "No valid patches in input" funnel that routes
    a malformed patch into the pending-resolver target_drift bucket.

    Resilience:
      - Observability: parse-failure paths emit JSONL log via
        `_log_haiku_parse_failure`.
      - Fuzzy fallback: when strict regex misses RATIONALE/DIFF markers,
        try case-insensitive + unanchored regex before falling back.
        parse_mode tag ('strict' | 'fuzzy' | 'failed') propagates
        explicit status — NO silent coerce.
    """
    raw = stdout.strip()

    rationale_m = _HAIKU_RATIONALE_RE.search(raw)
    touches_m = _HAIKU_TOUCHES_RE.search(raw)
    diff_m = _HAIKU_DIFF_RE.search(raw)

    # parse_mode tracking — 'strict' if both rationale + diff parsed via canonical
    # regex; 'fuzzy' if fuzzy fallback recovered either; 'failed' if both missed.
    strict_rationale_hit = rationale_m is not None
    strict_diff_hit = diff_m is not None

    rationale: str
    raw_diff: str
    parse_mode: str

    if strict_rationale_hit and strict_diff_hit:
        # Happy path — canonical markers present.
        rationale = rationale_m.group(1).strip()
        raw_diff = diff_m.group(1).strip()
        parse_mode = "strict"
    else:
        # Fuzzy fallback — case-insensitive + unanchored markers.
        fuzzy_rationale, fuzzy_diff = _try_fuzzy_parse(raw)
        # Prefer strict hits where present; fill the missing side with fuzzy.
        rationale_str = (
            rationale_m.group(1).strip()
            if strict_rationale_hit
            else (fuzzy_rationale or "")
        )
        diff_str = (
            diff_m.group(1).strip()
            if strict_diff_hit
            else (fuzzy_diff or "")
        )
        if rationale_str and diff_str:
            # At least one side came from fuzzy — explicit status, no silent coerce.
            rationale = rationale_str
            raw_diff = diff_str
            parse_mode = "fuzzy"
        else:
            # Both strict + fuzzy missed → failure path.
            rationale = rationale_str or "(no rationale parsed)"
            raw_diff = diff_str
            parse_mode = "failed"
            # Observability log on parse failure.
            _log_haiku_parse_failure(
                target_agent=target_file.stem,
                target_file=str(target_file),
                pattern_label="",  # caller scope — pattern label not visible here
                raw_response=raw,
                parse_failure_reason=(
                    f"strict_rationale={strict_rationale_hit} "
                    f"strict_diff={strict_diff_hit} "
                    f"fuzzy_rationale={fuzzy_rationale is not None} "
                    f"fuzzy_diff={fuzzy_diff is not None}"
                ),
            )

    # Normalize: strip fences + synthesize headers if missing (the count gate
    # applies inside _normalize_to_unified_diff for the headers-present path).
    diff = _normalize_to_unified_diff(raw_diff, target_file)

    # A REPLACE fragment that came back empty was refused by one of the add-only
    # rebuild sites rather than rebuilt into a silent append. The flag is read
    # below to stamp the rationale, so the pattern rows this class terminalizes
    # are filterable apart from a quality reject.
    is_removal_refused = not diff.strip() and _diff_is_replace_shape(
        _strip_markdown_fences(raw_diff)
    )

    # Validation gate — repair-or-reject: recount → rebuild → reject, never
    # store a diff that fails git apply --check. Every branch logs (no silent
    # drop).
    if diff.strip():
        gate_input = diff
        diff = _gate_validated_diff(diff, target_file)
        # Scoped past the gate's wrong-file arm, which also returns "" but is a
        # basename verdict rather than a refusal.
        is_removal_refused = (
            not diff.strip()
            and _diff_is_replace_shape(gate_input)
            and _get_foreign_header_basename(gate_input, target_file.name) is None
            and _get_diff_shape_violation(gate_input, target_file.name) is None
        )

    if is_removal_refused:
        rationale = f"{REMOVAL_REFUSAL_REASON_PREFIX}: {rationale}"

    touches = False
    if touches_m and touches_m.group(1).strip().lower() in {"true", "yes", "1"}:
        touches = True
    # Also detect frontmatter touches by scanning the diff itself for identity field changes.
    # A '+' line containing 'name:' or 'tools:' etc. at column ≤4 signals frontmatter.
    # The key-name scan is the secondary signal; where the diff LANDS is the deciding one.
    if not touches and diff:
        touches = _diff_touches_frontmatter(diff) or _diff_lands_in_frontmatter(
            diff, target_file
        )

    # Storage entry -- REFUSE past the bound, never truncate (see
    # STORED_DIFF_CHAR_LIMIT for why a partial diff is the worse outcome). Stored
    # empty, exactly as the F2 gate rejects, so the empty-diff arm of
    # classify_patch_area (R3) reaches the same 'reject' verdict by the path that
    # already exists; the stamped rationale is what separates this refusal from a
    # Haiku failure, and reaches the cycle report as the row's error.
    stored_diff = diff
    if len(diff) > STORED_DIFF_CHAR_LIMIT:
        sys.stderr.write(
            f"[daemon-cycle] OVERSIZE DIFF: {len(diff)} chars exceeds the "
            f"{STORED_DIFF_CHAR_LIMIT}-char storage bound for "
            f"{target_file.name} -- refusing (stored empty, never partial)\n"
        )
        rationale = f"{OVERSIZE_DIFF_REFUSAL_REASON_PREFIX}: {rationale}"
        stored_diff = ""

    return PatchProposal(
        target_file=str(target_file),
        rationale=rationale[:400],
        proposed_diff=stored_diff,
        touched_frontmatter=touches,
        estimated_added_lines=_count_added_lines(diff),
        estimated_removed_lines=_count_removed_lines(diff),
        raw_response=raw[:4000],
        parse_mode=parse_mode,
    )


def _count_kind_lines(diff: str, kind: DiffLineKind) -> int:
    """Count body lines of `kind` under the single diff body reading."""
    return sum(1 for line_kind, _line in _get_diff_line_kinds(diff) if line_kind == kind)


def _count_added_lines(diff: str) -> int:
    return _count_kind_lines(diff, "added")


def _count_removed_lines(diff: str) -> int:
    return _count_kind_lines(diff, "removed")


def _diff_touches_frontmatter(diff: str) -> bool:
    """Heuristic: any '+'/'-' line whose value side starts with a known identity key."""
    pattern = re.compile(
        rf"^[+-]\s*({'|'.join(re.escape(k) for k in FRONTMATTER_IDENTITY_FIELDS)})\s*:"
    )
    return any(pattern.match(line) for line in _get_diff_lines(diff))


def _diff_lands_in_frontmatter(diff: str, target: Path) -> bool:
    """Positional frontmatter signal: does the diff change the target's frontmatter span?

    WHY beside the key-name scan: that scan knows seven identity keys at column <= 4, so a
    key outside the list (permissionMode, hooks) or one written quoted lands in the
    frontmatter while reading as a body edit — and a body edit is the auto-apply tier.
    Position has no such list: landing_zone_guard applies the diff to a scratch copy and
    compares the span from line 1 through the line after the closing fence.

    Fail-closed: with the guard module missing the answer is True, the human-gated tier.
    """
    if not diff.strip():
        return False
    if _LANDING_ZONE_GUARD_IMPORT_EXC is not None:
        return True
    return landing_zone_guard.touches_frontmatter(diff, str(target))


# -- T3/T4: corpus-size telemetry + prose-only-add detection ----------------
#
# DETECTION-ONLY. These helpers NEVER block, reject, or alter cycle flow — they
# compute a signal and hand it to the caller for persistence. The governing plan
# (doc 57031) tasks T3/T4 mandate honest DETECTION labels: a growing rule corpus or an append-only patch produces a
# WARNING, never a fail-closed reject (false-blocking the learning loop is the
# worse failure than a missed warning).

# The compliance-rate computation lives in ONE shared module
# (hooks/compliance_telemetry.py) so the formula exists once (plan T3/T4 DRY
# requirement); its JSONL writer half is retired. The hooks dir is already on
# sys.path (added at module top for _pg_learning_dualwrite). Fail-soft: a missing shared module
# disables telemetry (detection-only) rather than crashing the cycle.
try:
    import compliance_telemetry as _compliance_telemetry
except Exception as _ct_import_exc:  # noqa: BLE001 — telemetry is non-critical
    # _compliance_telemetry is None is the SOLE disabled-state flag consulted.
    _compliance_telemetry = None  # type: ignore[assignment]
    sys.stderr.write(
        "[daemon-cycle] WARN: compliance_telemetry import failed — corpus/compliance "
        f"telemetry disabled (detection-only): {type(_ct_import_exc).__name__}: "
        f"{_ct_import_exc}\n"
    )

# T3 absolute-threshold seed multiplier — the day-one absolute alert threshold is
# the measured corpus size * this factor, so the alert is NOT red on the day the
# baseline is captured (alert-fatigue mitigation, plan T3 acceptance (b)).
CORPUS_THRESHOLD_SEED_FACTOR = 1.10

# Rough chars→tokens divisor (English prose ≈ 4 chars/token). The audit reports
# BOTH an exact word count and this token ESTIMATE — neither is a billing figure,
# only a relative growth signal, so a coarse divisor is sufficient.
_CHARS_PER_TOKEN = 4


def _corpus_files(
    rules_dir: Path = DEFAULT_RULES_DIR,
    global_rules_file: Path = GLOBAL_RULES_FILE,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> list[Path]:
    """The prompt corpus: every ``*.md`` under rules_dir, the agent bodies
    directly under agents_dir, and GLOBAL_RULES.md.

    Agent bodies glob non-recursively, mirroring ``_agent_roster`` — an archived
    or template body under a subdirectory is not corpus the loop appends to.
    GLOBAL_RULES.md itself lives in agents_dir; the set de-duplicates it.

    Returns a sorted, de-duplicated path list. A missing directory yields an
    empty list (detection-only — never raises into the cycle).
    """
    found: set[Path] = set()
    if rules_dir.is_dir():
        found.update(p for p in rules_dir.rglob("*.md") if p.is_file())
    if agents_dir.is_dir():
        found.update(p for p in agents_dir.glob("*.md") if p.is_file())
    if global_rules_file.is_file():
        found.add(global_rules_file)
    return sorted(found)


def compute_corpus_telemetry(
    rules_dir: Path = DEFAULT_RULES_DIR,
    global_rules_file: Path = GLOBAL_RULES_FILE,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> dict[str, int]:
    """Total word + estimated-token count across the prompt corpus (detection-only).

    Returns ``{"word_count", "token_estimate", "file_count"}``. An unreadable
    file is skipped (counted as zero, logged to stderr) so one bad file cannot
    poison the audit. NEVER raises into the cycle.
    """
    word_count = 0
    char_count = 0
    file_count = 0
    for path in _corpus_files(rules_dir, global_rules_file, agents_dir):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            print(
                f"[corpus-telemetry] skip unreadable corpus file {path.name}: {exc}",
                file=sys.stderr,
            )
            continue
        word_count += len(text.split())
        char_count += len(text)
        file_count += 1
    return {
        "word_count": word_count,
        "token_estimate": char_count // _CHARS_PER_TOKEN,
        "file_count": file_count,
    }


# --- Detection-only sink degradation channel --------------------------------

# Named channel for a detection-only measurement lost to a sink outage. The
# cycle MUST continue when the sink is down, so a skip has to leave a
# retrievable trace somewhere other than the cycle's exit status.
_SINK_DEGRADATIONS: list[dict[str, str]] = []


def get_sink_degradations() -> list[dict[str, str]]:
    """Degradations recorded so far — one entry per lost detection measurement."""
    return list(_SINK_DEGRADATIONS)


def clear_sink_degradations() -> None:
    _SINK_DEGRADATIONS.clear()


def record_sink_degradation(family: str, error: BaseException) -> None:
    """Record one lost detection-only measurement + emit its named warning.

    Named warning + named channel together are what separate this from silent
    absorption: the operator sees the line, and a later reader can enumerate
    exactly which measurements the outage cost.
    """
    detail = f"{type(error).__name__}: {str(error)[:160]}"
    _SINK_DEGRADATIONS.append({"family": family, "error": detail})
    sys.stderr.write(
        f"[daemon-cycle] WARN: sink unavailable — {family} measurement not "
        f"persisted: {detail}\n"
    )


def emit_corpus_audit(signal: dict[str, object], cycle_date: str) -> bool:
    """UPSERT one corpus-size audit signal into core.autoagent_corpus_audits.

    Returns True when the row was written. A sink outage returns False after
    recording the degradation — never raises into the cycle.
    """
    if not HAS_PG_LOOP_WRITE:
        record_sink_degradation(
            "corpus_size_audit", RuntimeError("PG helper import unavailable")
        )
        return False
    try:
        _pg_write_corpus_audit(
            cycle_date=cycle_date,
            word_count=signal["word_count"],
            token_estimate=signal["token_estimate"],
            file_count=signal["file_count"],
            trend_alert=signal["trend_alert"],
            trend_delta=signal["trend_delta"],
            absolute_alert=signal["absolute_alert"],
            seeded_threshold=signal["seeded_threshold"],
            compliance_rate=signal["compliance_rate"],
            override_rate=signal["override_rate"],
            gate_pass_count=signal["gate_pass_count"],
            gate_trip_count=signal["gate_trip_count"],
            gate_total_count=signal["gate_total_count"],
        )
        return True
    except Exception as exc:  # noqa: BLE001 — branched below, never absorbed
        record_sink_degradation("corpus_size_audit", exc)
        return False


def audit_corpus_size(
    *,
    rules_dir: Path = DEFAULT_RULES_DIR,
    global_rules_file: Path = GLOBAL_RULES_FILE,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    prev_word_count: int | None = None,
    absolute_threshold: int | None = None,
    gate_log_file: Path | None = None,
) -> dict[str, object]:
    """Corpus-size trend audit (DETECTION-ONLY — NEVER blocks).

    Computes the current word/token count, then decides whether to ALERT on
    EITHER axis (plan T3 acceptance (b)):

      * TREND-delta — when ``prev_word_count`` (last week's baseline) is supplied,
        alert when the corpus GREW week-over-week (current > prev).
      * Absolute — when ``absolute_threshold`` is supplied, alert when the current
        count exceeds it. A threshold SEEDED at ``current * 1.10`` (see
        ``CORPUS_THRESHOLD_SEED_FACTOR``) is NOT red on day one.

    Also records the TRUE COMPLIANCE-RATE (plan Principle 7 Goodhart guard: the
    proxy metric is compliance rate, NEVER rule-count or patch-count). The rate
    is ``pass / total`` over REAL gate encounters parsed from the durable
    workflow-gate trace log — a genuine rate in ``[0.0, 1.0]``, not the former
    degenerate ``1 - (trip)/(trip)`` 0/1 flag. When the log is absent/empty the
    rate is ``None`` (honest insufficient-data, never a fabricated value); the
    override dimension has no durable store, so ``override_rate`` is always
    ``None``.

    ONE-TIME SERIES STEP — for the Tier-3 reader of the multi-week series: the
    first reading taken after the corpus widened to the agent bodies jumps by
    the agents-directory word count. That step is a change of what is measured,
    not growth of what was already measured — read it as a new baseline and
    compare later readings against it, not across it. Harmless on the alert
    axes: the live call passes no ``prev_word_count``, so ``trend_delta`` stays
    null and no trend alert fires on the step.

    Returns the signal dict. Persistence is the caller's step (``emit_corpus_audit``
    → core.autoagent_corpus_audits); this function is pure measurement.
    """
    telemetry = compute_corpus_telemetry(rules_dir, global_rules_file, agents_dir)
    current_words = telemetry["word_count"]

    trend_alert = False
    trend_delta: int | None = None
    if prev_word_count is not None:
        trend_delta = current_words - int(prev_word_count)
        trend_alert = trend_delta > 0

    absolute_alert = False
    seeded_threshold = int(current_words * CORPUS_THRESHOLD_SEED_FACTOR)
    if absolute_threshold is not None:
        absolute_alert = current_words > int(absolute_threshold)

    # TRUE compliance rate from the shared SoT (gate-trace event source). When the
    # shared module is unavailable, degrade to insufficient-data (None) — never a
    # fabricated 0.0/1.0.
    if _compliance_telemetry is not None:
        compliance = _compliance_telemetry.compute_compliance_rate(log_file=gate_log_file)
    else:
        # Module absent → the same insufficient-data shape, hand-built here so the
        # disabled path stays self-contained (the shared factory is unreachable).
        compliance = {
            "compliance_rate": None,
            "gate_pass_count": 0,
            "gate_trip_count": 0,
            "gate_total_count": 0,
            "override_rate": None,
            "compliance_source": None,
        }

    signal: dict[str, object] = {
        "signal_type": "corpus_size_audit",
        "detection_only": True,
        "word_count": current_words,
        "token_estimate": telemetry["token_estimate"],
        "file_count": telemetry["file_count"],
        "trend_alert": trend_alert,
        "trend_delta": trend_delta,
        "absolute_alert": absolute_alert,
        "seeded_threshold": seeded_threshold,
        # Real rate (None when insufficient data) + the raw counts behind it.
        "compliance_rate": compliance["compliance_rate"],
        "override_rate": compliance["override_rate"],
        "gate_pass_count": compliance["gate_pass_count"],
        "gate_trip_count": compliance["gate_trip_count"],
        "gate_total_count": compliance["gate_total_count"],
    }
    return signal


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


# -- reference-resolution guard ---------------------------------------------
#
# run_pre_verify delegates entirely to an LLM over 4 semantic axes (C1-C4) with
# NO mechanical on-disk existence check on path/rule pointers a diff INTRODUCES,
# so a plausible-but-DEAD pointer (a since-moved rule path — e.g. the pre-move
# `~/.claude/rules/core-*.md` form that lost its `glass-atrium/` segment) sails
# through. This deterministic pass resolves every in-scope pointer token added by
# the diff against the filesystem and WARNS on a miss. It is DETECTION-ONLY —
# never a hard reject (per shared-self-improve-hygiene.md Prose-Only-Add: false-
# blocking the learning loop is the worse failure than a missed warning).

# The harness root under which a bare `rules/...` reference resolves.
_HARNESS_ROOT = HOME / ".claude"

# A path token ending in `.md`. The char class deliberately admits glob `*` and
# `<var>` chars so a globbed / placeholder token is captured WHOLE — then excluded
# below — instead of matching only its literal prefix.
_MD_POINTER_RE = re.compile(r"[~\w.][\w./~<>*-]*\.md\b")

# An illustrative line (example / e.g. / i.e.) cites a form, not a live reference.
# NB: `e.g.` / `i.e.` end in a period (non-word char) so a trailing `\b` would
# never match after them — the word-boundary anchor rides only the word forms.
_EXAMPLE_CONTEXT_RE = re.compile(
    r"(?:\be\.g\.|\bi\.e\.|\bexamples?\b|\bfor instance\b)", re.IGNORECASE
)


def _iter_added_reference_lines(diff: str) -> list[str]:
    """Added ('+') diff lines OUTSIDE any fenced code block, diff-prefix stripped.

    Added lines are the ``_get_diff_line_kinds`` body reading, ``+++ `` included.
    A ``` fence toggles collection off: fenced content is an illustrative snippet
    (a rule QUOTE / worked example), not a live pointer. Fence state is tracked
    across context AND added lines so a fence opened on a context line still
    suppresses the added lines inside it.
    """
    out: list[str] = []
    in_fence = False
    for kind, raw_line in _get_diff_line_kinds(diff):
        if kind in ("header", "hunk"):
            continue
        marker = raw_line[:1]
        content = raw_line[1:] if marker in "+- " else raw_line
        if content.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        if kind == "added":
            out.append(content)
    return out


def _resolve_reference_token(token: str) -> Path | None:
    """Map an in-scope pointer token to the on-disk Path to check, else None.

    In-scope forms (conservative — only these resolve): tilde-absolute
    `~/.claude/...`, bare `.claude/...` (the /-lookbehind-blindspot form), and
    relative `rules/...` (resolved under the harness root). Any other token
    (a bare filename, a non-harness path) is out of scope → None.
    """
    if token.startswith("~/.claude/"):
        return Path(token).expanduser()
    if token.startswith(".claude/"):
        return HOME / token
    if token.startswith("rules/"):
        return _HARNESS_ROOT / token
    return None


def classify_dead_reference(
    diff: str,
    *,
    target_file: str = "",
    record: bool = True,
) -> dict[str, object]:
    """Deterministic dead-reference detector for ADDED pointer tokens (DETECTION-ONLY).

    For each `+` added line (outside fenced code / example context) it extracts
    every in-scope `.md` pointer token, EXCLUDES any carrying a glob `*` or a
    `<var>` placeholder, then resolves the rest on disk (``.exists()`` follows
    symlinks). A token that does NOT resolve is a DEAD reference → collected.

    Emits a ``reference_resolution`` WARNING as a loud stderr note when ≥1 dead
    reference is found (``record`` gates it). It NEVER rejects the patch.
    """
    dead: list[str] = []
    checked_count = 0
    for line in _iter_added_reference_lines(diff):
        if _EXAMPLE_CONTEXT_RE.search(line):
            continue
        for token in _MD_POINTER_RE.findall(line):
            # Glob / placeholder tokens describe a FORM, not a real file.
            if "*" in token or "<" in token or ">" in token:
                continue
            resolved = _resolve_reference_token(token)
            if resolved is None:
                continue
            checked_count += 1
            if not resolved.exists():
                dead.append(token)

    is_dead = bool(dead)
    signal: dict[str, object] = {
        "signal_type": "reference_resolution",
        "detection_only": True,
        "classification": "dead-reference" if is_dead else "ok",
        "warning": is_dead,
        "dead_references": dead,
        "checked_count": checked_count,
        "target_file": target_file,
    }
    if record and is_dead:
        sys.stderr.write(
            "[daemon-cycle] WARN: dead-reference — added line(s) cite "
            f"unresolved pointer(s) {dead} in target={target_file or '<unknown>'} "
            "→ DETECTION-ONLY warning (patch NOT rejected).\n"
        )
    return signal


# -- M4: area classification gate -------------------------------------------


def _target_in_agents_dir(target: Path, agents_dir: Path) -> bool:
    """True iff ``target`` is a member of ``agents_dir`` under a symlink-farm layout.

    The live layout makes a strict ``target.resolve().relative_to(agents_dir
    .resolve())`` reject EVERY legitimate member: agents_dir is a REAL directory
    whose ``*.md`` entries are per-FILE symlinks into another tree, so resolving
    the member jumps trees while resolving the directory does not. Containment
    therefore accepts ANY of:
      1. lexical — the non-symlink-resolved absolute path is under agents_dir
         (``normpath`` collapses ``..`` escapes, so traversal still rejects);
      2. canonical — realpath(target) under realpath(agents_dir) (covers an
         agents_dir that is ITSELF a symlink);
      3. member identity — realpath(target) equals the realpath of the
         same-named agents_dir entry (covers a target given directly as a
         member symlink's destination path).
    """
    target_lex = Path(os.path.abspath(str(target)))
    agents_lex = Path(os.path.abspath(str(agents_dir)))
    if target_lex.is_relative_to(agents_lex):
        return True
    target_real = Path(os.path.realpath(str(target)))
    if target_real.is_relative_to(Path(os.path.realpath(str(agents_dir)))):
        return True
    return target_real == Path(os.path.realpath(str(agents_lex / target_lex.name)))


def classify_patch_area(
    patch: PatchProposal,
    target_agent_path: Path,
    *,
    seen_targets: set[str] | None = None,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> Classification:
    """Apply-area gate — body-auto / frontmatter-dryrun / reject.

    WHY this ordering:
        1. Reject FIRST — out-of-scope / conflict checks must short-circuit
           before we look at content (no point classifying a patch that
           targets a non-agent file).
        2. Frontmatter SECOND — identity fields are sensitive. Even a
           single-line skills change deserves dry-run human review.
        3. Body-auto LAST — only patches that survived the above two
           checks AND fit the small-edit budget reach auto-apply.
    """
    abs_path = target_agent_path.resolve()

    # --- reject path ------------------------------------------------------

    # R1: target outside agents/ (e.g. ~/.claude/rules/*.md, /tmp/anything).
    # Dual lexical/canonical check — the per-file symlink-farm layout breaks a
    # strict resolve()+relative_to (see _target_in_agents_dir).
    if not _target_in_agents_dir(target_agent_path, agents_dir):
        return "reject"

    # R2: target file does not exist → would be a NEW agent (out of scope here)
    if not target_agent_path.exists():
        return "reject"

    # R3: empty diff = nothing to classify (Haiku failed / skipped)
    if not patch.proposed_diff.strip():
        return "reject"

    # R4: same target already queued in this cycle (conflict guard)
    if seen_targets is not None and str(abs_path) in seen_targets:
        return "reject"

    # --- frontmatter dry-run ----------------------------------------------

    if patch.touched_frontmatter or _diff_lands_in_frontmatter(
        patch.proposed_diff, target_agent_path
    ):
        return "frontmatter-dryrun"

    # --- body-auto (final gate) -------------------------------------------

    if patch.estimated_added_lines > BODY_AUTO_LINE_LIMIT:
        # Body-only but too large → still defer to dry-run so a human eyes it.
        return "frontmatter-dryrun"

    return "body-auto"


# -- safety tier classification (2-tier model) ------------------------------


def classify_safety_tier(patch: PatchProposal) -> str:
    """Return 'safety' when patch matches an irreversible/external-effect rule,
    else empty string. The empty case is auto-eligible (body-auto-bound, not
    a safety override).

    Three triggers per core-security.md High-impact actions:
      1. target_file path matches a sensitive-file regex (GLOBAL_RULES,
         scope-security.md, .env, com.claude.*.plist /
         com.glass-atrium.*.plist). The tuple's own header states what the
         agent-body reach of this call leaves such a row able to buy.
      2. proposed_diff body contains a sensitive-token regex. The tuple
         _SAFETY_SENSITIVE_DIFF_PATTERNS is the authority for the row set —
         forced deletion, permission/ACL, TCC reset, launchctl lifecycle,
         force-push, destructive-git recovery forms, published-history
         rewrite, DB drop, dynamic execution — and each row carries its own
         scope comment there.
      3. touched_frontmatter=True (name/tools/scope/etc. — identity surface)

    Empty diff → no safety classification (downstream classify_patch_area
    already routes empty-diff to 'reject').

    Idempotent — same input → same verdict. Word-boundary regex protects
    against `farm`/`confirm` false positives.
    """
    # Empty diff is benign — downstream classify_patch_area handles reject.
    if not patch.proposed_diff.strip():
        return ""

    # Trigger 3: frontmatter identity touched (already implied by
    # touched_frontmatter flag; classify_patch_area defers to dry-run, but
    # we still surface 'safety' for downstream user-approval routing).
    if patch.touched_frontmatter or _diff_lands_in_frontmatter(
        patch.proposed_diff, Path(patch.target_file or "")
    ):
        return "safety"

    # Trigger 1: sensitive target path. Shared primitive — same matcher the
    # update skill's python helper imports (T15, single compiled source).
    if match_sensitive_path(patch.target_file or "") is not None:
        return "safety"

    # Trigger 2: sensitive diff body content (ADDED lines only). Shared
    # primitive — see match_sensitive_diff.
    if match_sensitive_diff(patch.proposed_diff) is not None:
        return "safety"

    return ""


# -- pre-verify (4-axis meta-prompt-engineer review) ---------------------------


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


_MD_HEADING_RE = re.compile(r"^#{1,6} ")


def _split_heading_blocks(text: str) -> list[str]:
    """Split markdown into whole heading blocks — leading preamble, then one per heading."""
    blocks: list[str] = []
    current: list[str] = []
    for line in text.splitlines(keepends=True):
        if current and _MD_HEADING_RE.match(line):
            blocks.append("".join(current))
            current = []
        current.append(line)
    if current:
        blocks.append("".join(current))
    return blocks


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


def _model_class(model_id: str) -> str:
    """Extract the model family token from an id — 'claude-haiku-4-5' → 'haiku'.

    Unknown shapes collapse to the lowercased id so a non-matching pair is never
    falsely reported as evaluator-independent.
    """
    lowered = model_id.strip().lower()
    for family in ("haiku", "sonnet", "opus"):
        if family in lowered:
            return family
    return lowered


def resolve_verifier_model(
    author_model: str = WORKER_MODEL,
    verifier_model: str = PRE_VERIFY_MODEL,
) -> str:
    """Return the verifier model, warning when it shares the author's class.

    AD-9 evaluator independence: prefer a verifier whose model class differs from
    the proposal author's (CALM self-preference precedent). Feasibility gate —
    when no distinct verifier model is configured the classes match; that is
    surfaced as a loud ADVISORY (stderr WARN, Precondition Loud-Fail) but NEVER
    blocks the loop (advisory-first rollout). Axis order in the verify prompt is
    fixed and the 4 axes are independent PASS/FAIL checks (not ranked
    candidates), so no self-preference-via-ordering applies — order randomization
    is intentionally kept out here, the class-independence axis is the mitigation.
    """
    if _model_class(verifier_model) == _model_class(author_model):
        sys.stderr.write(
            "[daemon-cycle] WARN: evaluator independence not satisfied — verifier "
            f"class {_model_class(verifier_model)!r} == proposal-author class "
            "(self-preference risk, CALM); set AUTOAGENT_PRE_VERIFY_MODEL to a "
            "different class to enable independent verification\n"
        )
    return verifier_model


def run_pre_verify(
    patch: PatchProposal,
    pattern: Pattern,
    *,
    claude_bin: str = CLAUDE_BIN,
    timeout_sec: int = PRE_VERIFY_TIMEOUT_SEC,
    skip_pre_verify: bool = False,
) -> PreVerifyResult:
    """Invoke meta-prompt-engineer (Haiku) to verify a single patch against 4 axes.

    Conservative-by-default semantics:
      - claude CLI failure / timeout / non-zero exit → passed=False (fail-safe).
      - missing rule file → still call verifier (it sees "(file not available)"
        and will FAIL the affected axis).
      - skip_pre_verify=True → skipped (axes empty, passed=False) so the caller
        keeps the patch off the auto-apply path.

    Idempotent: same patch + same on-disk rule files → same prompt → Haiku
    output may vary slightly token-wise but the strict-format axis grid
    parsing collapses noise; identical inputs typically yield identical axes.
    """
    start_ns = time.monotonic_ns()

    if skip_pre_verify:
        return PreVerifyResult(
            passed=False,
            rationale="skip_pre_verify=True (test/preflight)",
            axes={},
            status="skipped:flag",
            latency_ms=0,
        )

    if not patch.proposed_diff.strip():
        return PreVerifyResult(
            passed=False,
            rationale="empty proposed_diff — nothing to verify",
            axes={},
            status="skipped:empty-diff",
            latency_ms=(time.monotonic_ns() - start_ns) // 1_000_000,
        )

    prompt = _build_pre_verify_prompt(patch, pattern)
    # AD-9: resolve the verifier model (warns on same-class-as-author, advisory).
    verifier_model = resolve_verifier_model()
    tier_argv, env = _get_tier_call("pre_verify")

    try:
        # Same tool-less sandbox as the worker call: the prompt embeds the
        # proposed diff and the agent body, both attacker-influenced.
        with sandbox_cwd() as call_cwd:
            completed = subprocess.run(  # nosec — list form, no shell=True
                [
                    claude_bin,
                    "-p", prompt,
                    "--output-format", "text",
                    "--max-budget-usd", PRE_VERIFY_MAX_BUDGET_USD,
                    "--model", verifier_model,
                    *SANDBOX_ARGV,
                    *tier_argv,
                ],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                check=False,
                env=env,
                cwd=call_cwd,
            )
    except subprocess.TimeoutExpired:
        return PreVerifyResult(
            passed=False,
            rationale=f"pre-verify timeout after {timeout_sec}s — conservative fail",
            axes={},
            status=f"error:timeout-{timeout_sec}s",
            latency_ms=timeout_sec * 1000,
        )
    except FileNotFoundError:
        return PreVerifyResult(
            passed=False,
            rationale=f"claude CLI not found: {claude_bin} — conservative fail",
            axes={},
            status="error:cli-not-found",
            latency_ms=(time.monotonic_ns() - start_ns) // 1_000_000,
        )

    elapsed_ms = (time.monotonic_ns() - start_ns) // 1_000_000

    if completed.returncode != 0:
        snippet = (completed.stderr or completed.stdout or "")[:200].replace("\n", " ")
        return PreVerifyResult(
            passed=False,
            rationale=f"pre-verify CLI exit={completed.returncode}: {snippet}",
            axes={},
            status=f"error:exit-{completed.returncode}",
            latency_ms=elapsed_ms,
        )

    axes, explicit_verified, rationale = _parse_pre_verify_response(completed.stdout)
    # passed iff: all 4 axes PASS AND explicit verdict == verified.
    # The dual gate (axes + verdict) protects against the verifier emitting
    # PASS on every axis but writing "VERDICT: unverified" or vice versa.
    all_axes_pass = all(axes.get(k, False) for k in ("C1", "C2", "C3", "C4"))
    passed = all_axes_pass and explicit_verified

    return PreVerifyResult(
        passed=passed,
        rationale=rationale,
        axes=axes,
        status="ok",
        latency_ms=elapsed_ms,
    )


# -- Report emission --------------------------------------------------------


def emit_report(report: CycleReport, out_path: Path) -> None:
    """Atomic JSON write — mktemp + os.replace within the same directory."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(_report_to_dict(report), ensure_ascii=False, indent=2)
    fd, tmp_name = tempfile.mkstemp(
        prefix=out_path.name + ".",
        suffix=".tmp",
        dir=str(out_path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.write("\n")
        os.replace(tmp_name, out_path)
    except OSError:
        # Best-effort cleanup of the tempfile on failure.
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise


RUN_NONCE_ENV = "AUTOAGENT_RUN_NONCE"
_RUN_NONCE_RE = re.compile(r"^[0-9a-f]{32,128}$")


def get_run_nonce() -> str | None:
    """This run's nonce from daemon-cycle.sh; None when unset or malformed (no field written)."""
    nonce = os.environ.get(RUN_NONCE_ENV, "")
    return nonce if _RUN_NONCE_RE.fullmatch(nonce) else None


def _report_to_dict(report: CycleReport) -> dict:
    # the driver pushes a report only when it carries the nonce it handed this run
    nonce = get_run_nonce()
    return {
        **({"run_nonce": nonce} if nonce is not None else {}),
        "cycle_date": report.cycle_date,
        "generated_at": report.generated_at,
        "patterns_processed": report.patterns_processed,
        "cost_guard": report.cost_guard,
        "patches": [asdict(p) for p in report.patches],
        "manifest_ingest": (
            asdict(report.manifest_ingest) if report.manifest_ingest is not None else None
        ),
        "power_check": report.power_check,
    }


def render_report_json(report: CycleReport) -> str:
    """Convenience: return the JSON string (used by --stdout mode)."""
    return json.dumps(_report_to_dict(report), ensure_ascii=False, indent=2)


# -- Loop-event emission (PG single sink) ----------------------------------
#
# At each cycle end, the module maps PatchResult → loop_event row and UPSERTs it
# directly via the _pg_dual_write_daemon.py helper. File append is forbidden
# (file-sink elimination doctrine).


def _coerce_eval_result(patch: PatchResult) -> str:
    """PatchResult → eval_result varchar(32) mapping.

    Priority:
      1) reject classification → 'reject' (Haiku empty diff / missing target / scope breach)
      2) frontmatter-dryrun → 'frontmatter_dryrun' (user review queue)
      3) body-auto + pre-verify pass → 'verified'
      4) body-auto + pre-verify fail → 'unverified'
      5) body-auto + pre-verify skip (skip_haiku/preflight) → 'skipped'
      6) unknown classification → 'unknown' (defensive)

    eval_result is varchar(32) — must not exceed 32 chars.
    """
    classification = patch.classification
    if classification == "reject":
        return "reject"
    if classification == "frontmatter-dryrun":
        return "frontmatter_dryrun"
    if classification == "body-auto":
        # pre_verify_passed=None → pre-verify did not run (skip path).
        if patch.pre_verify_passed is True:
            return "verified"
        if patch.pre_verify_passed is False:
            # Distinguish skipped:* from error:* — skipped is a normal skip.
            if patch.pre_verify_status.startswith("skipped:"):
                return "skipped"
            return "unverified"
        return "skipped"
    return "unknown"


def _aggregate_loop_events(report: CycleReport) -> list[dict[str, object]]:
    """CycleReport → list of loop_event envelopes.

    When multiple patches share the same (event_ts, agent, eval_result) key,
    pre-aggregate and emit a single envelope to avoid UNIQUE-INDEX collision
    (UPSERT overwrite) data loss.

    Aggregation rules:
      - changes_added: sum of patches[].estimated_added_lines for the same key.
        That count is taken from the FULL diff (proposed_diff is stored whole or,
        past STORED_DIFF_CHAR_LIMIT, refused and stored empty -- so re-deriving
        from it reports 0 for every refused row).
      - changes_removed: sum of patches[].estimated_removed_lines for the same key,
        taken from the same FULL diff as changes_added.
      - rice: None — the daemon does not compute RICE.

    Empty patches[] (patterns_processed=0) → empty list.
    """
    if not report.patches:
        return []

    # Per-(agent, eval_result) accumulators within one cycle.
    added_by_key: dict[tuple[str, str], int] = defaultdict(int)
    removed_by_key: dict[tuple[str, str], int] = defaultdict(int)
    for patch in report.patches:
        agent = (patch.pattern_agent or "").strip()
        if not agent:
            continue  # pre-empt a helper NOT NULL violation
        eval_result = _coerce_eval_result(patch)[:EVAL_RESULT_MAX_LEN]
        # Use the accurate counts carried from the full diff; re-deriving from
        # proposed_diff would report 0 for a row refused at STORED_DIFF_CHAR_LIMIT.
        key = (agent, eval_result)
        added_by_key[key] += max(0, int(patch.estimated_added_lines))
        removed_by_key[key] += max(0, int(patch.estimated_removed_lines))

    envelopes: list[dict[str, object]] = []
    # Census class — the pre-aggregation above IS the census key, so it stays.
    for (agent, eval_result), changes_added in added_by_key.items():
        changes_removed = removed_by_key[(agent, eval_result)]
        envelopes.append(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    "event_ts": report.generated_at,
                    "agent": agent,
                    "eval_result": eval_result,
                    "changes_added": int(changes_added),
                    "changes_removed": int(changes_removed),
                    "rice": None,  # daemon does not compute RICE
                    "subject": None,
                },
            }
        )
    return envelopes


def _invoke_pg_helper(envelope: dict[str, object]) -> bool:
    """Invoke the helper — module import first, subprocess fallback.

      - HAS_PG_LOOP_WRITE=True  → direct function call (no subprocess fork, ~100-170ms saved/envelope)
      - HAS_PG_LOOP_WRITE=False → subprocess call (psycopg-missing backward-compat)

    fail-loud-and-skip:
      - module-call exception → stderr log + False (never abort the cycle)
      - subprocess exception (timeout, FileNotFoundError, …) → stderr log + False
      - the helper records PG failures in hook_failures itself, so returncode is
        not a success signal → True means only that the call itself completed.
    """
    if HAS_PG_LOOP_WRITE:
        return _invoke_pg_helper_module(envelope)
    return _invoke_pg_helper_subprocess(envelope)


def _invoke_pg_helper_module(envelope: dict[str, object]) -> bool:
    """Module-import path — call write_autoagent_loop_event directly.

    envelope shape: {"op": "write_autoagent_loop_event", "args": {...}}
    args maps 1:1 to the write_autoagent_loop_event(**kwargs) signature.
    """
    op = envelope.get("op")
    if op != "write_autoagent_loop_event":
        # emit_loop_events currently calls only write_autoagent_loop_event (defensive).
        sys.stderr.write(
            f"[daemon-cycle] WARN: module-import path unsupported op: {op}\n"
        )
        return False
    args = envelope.get("args", {})
    if not isinstance(args, dict):
        sys.stderr.write(
            f"[daemon-cycle] WARN: envelope.args not dict: {type(args).__name__}\n"
        )
        return False
    try:
        _pg_write_loop_event(**args)
        return True
    except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
        # Never abort the cycle — daemon status reporting must not break.
        sys.stderr.write(
            "[daemon-cycle] WARN: loop_event module call failed: "
            f"{type(exc).__name__}: {str(exc)[:160]}\n"
        )
        return False


def _invoke_pg_helper_subprocess(envelope: dict[str, object]) -> bool:
    """Subprocess fallback — backward-compat path on module-import failure.

    Same pattern as the _pg_push_autoagent_cycle.py peer — preserves
    fail-loud-and-skip in psycopg-missing environments.
    """
    try:
        subprocess.run(  # nosec — list form, no shell=True
            ["python3", str(PG_DUAL_WRITE_HELPER)],
            input=json.dumps(envelope),
            text=True,
            timeout=PG_HELPER_TIMEOUT_SEC,
            check=False,
        )
        return True
    except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as exc:
        # Never abort the cycle — daemon status reporting must not break.
        sys.stderr.write(
            "[daemon-cycle] WARN: loop_event helper subprocess failed: "
            f"{type(exc).__name__}: {str(exc)[:160]}\n"
        )
        return False


def emit_loop_events(report: CycleReport) -> int:
    """CycleReport → core.autoagent_loop_events UPSERT (PG direct, no JSONL).

    Idempotent: every envelope here is census-class, so the helper's census arm —
    ON CONFLICT (event_ts, agent, eval_result) WHERE subject IS NULL DO UPDATE —
    turns a same-cycle re-run into an UPDATE, not a duplicate INSERT (0 row growth).

    The module-import path (HAS_PG_LOOP_WRITE=True) calls the already-loaded
    function regardless of helper-file existence; only the subprocess fallback
    needs the PG_DUAL_WRITE_HELPER.exists() check.

    Returns: count of successfully-called envelopes (verification/metrics).
    """
    envelopes = _aggregate_loop_events(report)
    if not envelopes:
        return 0
    if not HAS_PG_LOOP_WRITE and not PG_DUAL_WRITE_HELPER.exists():
        sys.stderr.write(
            f"[daemon-cycle] WARN: PG helper missing AND module unavailable — "
            f"skip loop emit: {PG_DUAL_WRITE_HELPER}\n"
        )
        return 0
    succeeded = 0
    for envelope in envelopes:
        if _invoke_pg_helper(envelope):
            succeeded += 1
    sys.stderr.write(
        f"[daemon-cycle] loop_events emitted={succeeded}/{len(envelopes)} "
        f"event_ts={report.generated_at} "
        f"path={'module' if HAS_PG_LOOP_WRITE else 'subprocess'}\n"
    )
    return succeeded


# -- cycle-level all-reject alert --------------------------------------------

# Terminal non-output statuses every all-reject discriminator reads. Named once
# so the in-memory and the persisted walk cannot drift apart on the set.
# 'unadjudicated' only reaches _is_non_adjudication_reject here, never counts.
_TERMINAL_NEGATIVE_STATUSES = frozenset({"rejected", "reverted", "unadjudicated"})


def _is_non_adjudication_reject(status: str, rationale: str | None) -> bool:
    """A terminal row that was never genuinely adjudicated.

    The single discriminator both all-reject walks and consecutive_reject_count
    set a row aside on, delegated to classify_failure_rationale — never a
    parallel rationale.startswith(...) test, and never a status/agent carve-out
    per infra class.

    Status-gated deliberately: an 'unadjudicated' row is set aside by status
    alone — its writer already classified it non-adjudicating. Of the rest ONLY
    a 'rejected' row is classifiable. A
    'pending'/'snoozed'/'applied' row is pipeline output and is judged by status
    alone — classifying it would let a blank-rationale queued row vanish instead
    of breaking the streak, silently extending it over a night that shipped.
    'reverted' is terminal by status for the same reason, in the other direction.
    """
    if status == "unadjudicated":
        return True
    return (
        status == "rejected"
        and classify_failure_rationale(rationale or "") in _NON_ADJUDICATION_CLASSES
    )


CYCLE_VERDICT = SimpleNamespace(
    # core."CycleVerdict" labels — one cycle date's state in the all-reject walk
    EXTENDS="extends",
    NEUTRAL="neutral",
    BREAKS="breaks",
)
_CYCLE_VERDICTS_MIGRATION = "20261008000000_add_trial_ledger_and_cycle_verdicts"
# Walk horizon in DISTINCT DATES; the backfill reads the same horizon of reports
_ALL_REJECT_HORIZON_DATES = 400


def _get_date_verdict(rows: Iterable[tuple[str, str | None]]) -> str:
    """One cycle date's (status, rationale) rows → its CYCLE_VERDICT label.

    Any row that is not terminal-negative breaks (a queued or applied row is
    pipeline output); a date whose rejects ALL classify non-adjudicating is
    neutral, like a quiet night; a date carrying >=1 adjudicating reject extends.
    """
    verdict = CYCLE_VERDICT.NEUTRAL
    for status, rationale in rows:
        if status not in _TERMINAL_NEGATIVE_STATUSES:
            return CYCLE_VERDICT.BREAKS
        if not _is_non_adjudication_reject(status, rationale):
            verdict = CYCLE_VERDICT.EXTENDS
    return verdict


def _get_streak_from_verdicts(verdicts: Iterable[str]) -> int:
    """Leading run of extending dates over verdicts newest-first; neutral skips, breaks stops."""
    streak = 0
    for verdict in verdicts:
        if verdict == CYCLE_VERDICT.BREAKS:
            return streak
        if verdict == CYCLE_VERDICT.EXTENDS:
            streak += 1
    return streak


def _all_reject_streak_from_rows(rows: list[tuple[object, str, str | None]]) -> int:
    """Leading run of all-reject dates over (cycle_date, status, rationale) rows.

    Rows arrive newest-date-first, so equal dates are contiguous; each date is
    judged by _get_date_verdict — the same state a stored verdict row carries.
    """
    return _get_streak_from_verdicts(
        _get_date_verdict((status, rationale) for _date, status, rationale in date_rows)
        for _cycle_date, date_rows in groupby(rows, key=lambda row: row[0])
    )


def _has_cycle_verdicts_table(cur: object) -> bool:
    cur.execute("SELECT to_regclass('core.autoagent_cycle_verdicts')")
    row = cur.fetchone()
    return bool(row and row[0])


def _prior_all_reject_cycle_count(current_cycle_date: str) -> int:
    """Leading run of persisted all-reject cycles STRICTLY BEFORE the current one.

    Walks the stored cycle-time verdicts (core.autoagent_cycle_verdicts), so a
    later status change on a past proposal cannot rewrite a past date. The
    current cycle is judged from the in-memory report — excluding it here keeps
    a same-day re-run from double-counting today. A schema without the verdict
    table falls back to the proposals walk with a DEGRADED line naming the
    migration. PG unavailable / read error → 0 (fail-open: a read failure must
    never fabricate an alert).
    """
    if not HAS_PG_LOOP_WRITE or not current_cycle_date:
        return 0
    try:
        with _pg_connect() as conn, conn.cursor() as cur:
            if _has_cycle_verdicts_table(cur):
                return _get_stored_verdict_streak(cur, current_cycle_date)
            rows = _get_proposal_streak_rows(cur, current_cycle_date)
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] all-reject alert: PG read failed — "
            f"fail-open (count=0): {type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return 0

    return _all_reject_streak_from_rows(rows)


def _get_stored_verdict_streak(cur: object, current_cycle_date: str) -> int:
    """Leading all-reject run over the stored verdicts of the horizon dates before the current."""
    cur.execute(
        "SELECT verdict::text FROM core.autoagent_cycle_verdicts "
        "WHERE cycle_date < %s::date ORDER BY cycle_date DESC LIMIT %s",
        (current_cycle_date, _ALL_REJECT_HORIZON_DATES),
    )
    return _get_streak_from_verdicts(row[0] for row in cur.fetchall())


def _get_proposal_streak_rows(
    cur: object, current_cycle_date: str
) -> list[tuple[object, str, str | None]]:
    """(cycle_date, status, rationale) rows of the horizon dates before the current, newest first.

    The fallback walk for a schema without the verdict table — announced by a DEGRADED line.
    """
    sys.stderr.write(
        "[daemon-cycle] all-reject alert: DEGRADED — "
        "core.autoagent_cycle_verdicts absent (apply migration "
        f"{_CYCLE_VERDICTS_MIGRATION}); walking proposal statuses\n"
    )
    cur.execute(
        "SELECT cycle_date, status::text, rationale "
        "FROM core.autoagent_proposals "
        # bound on DISTINCT DATES — a row LIMIT would shrink the horizon, several rows per date
        "WHERE cycle_date IN ("
        "SELECT cycle_date FROM core.autoagent_proposals "
        "WHERE cycle_date < %s::date "
        "GROUP BY cycle_date ORDER BY cycle_date DESC LIMIT %s) "
        "ORDER BY cycle_date DESC",
        (current_cycle_date, _ALL_REJECT_HORIZON_DATES),
    )
    return cur.fetchall()


def create_cycle_verdicts(report: CycleReport, *, reports_dir: Path = DEFAULT_REPORTS_DIR) -> int:
    """Insert this cycle's verdict plus one per earlier report date with no row → rows inserted.

    Insert-only (ON CONFLICT DO NOTHING): a same-day re-run and a repeated
    backfill write nothing. The backfill reads the status-bearing cycle reports
    of the walk's horizon; a date with neither a row nor such a report stays
    absent. A schema without the table skips with a line naming the migration.
    Raises on any other PG fault — the caller logs and skips.
    """
    if not HAS_PG_LOOP_WRITE or not report.cycle_date:
        return 0
    with _pg_connect() as conn:
        with conn.cursor() as cur:
            if not _has_cycle_verdicts_table(cur):
                sys.stderr.write(
                    "[daemon-cycle] cycle verdicts: SKIP — core.autoagent_cycle_verdicts "
                    f"absent (apply migration {_CYCLE_VERDICTS_MIGRATION})\n"
                )
                return 0
            inserted = _create_verdict_rows(cur, report, reports_dir)
        conn.commit()
    return inserted


def _create_verdict_rows(cur: object, report: CycleReport, reports_dir: Path) -> int:
    cur.execute(
        "SELECT cycle_date::text FROM core.autoagent_cycle_verdicts WHERE cycle_date < %s::date",
        (report.cycle_date,),
    )
    stored_dates = {row[0] for row in cur.fetchall()}
    backfill = _get_report_backfill(reports_dir, report.cycle_date, stored_dates)
    inserted = 0
    for cycle_date, verdict in [(report.cycle_date, _get_report_verdict(report)), *backfill]:
        cur.execute(
            "INSERT INTO core.autoagent_cycle_verdicts (cycle_date, verdict) "
            'VALUES (%s::date, %s::core."CycleVerdict") ON CONFLICT (cycle_date) DO NOTHING',
            (cycle_date, verdict),
        )
        inserted += cur.rowcount == 1
    sys.stderr.write(
        f"[daemon-cycle] cycle verdicts: inserted={inserted} backfill_candidates={len(backfill)}\n"
    )
    return inserted


def _get_report_backfill(
    reports_dir: Path, current_cycle_date: str, stored_dates: set[str]
) -> list[tuple[str, str]]:
    """(cycle_date, verdict) per horizon report date before the current one that has no row.

    A report counts only when every patch carries a status — older reports
    predate the field. An unreadable or malformed report is named on stderr and
    skipped, so no report can suppress the current date's insert.
    """
    backfill: list[tuple[str, str]] = []
    for day, path in _get_horizon_reports(reports_dir, current_cycle_date):
        if day in stored_dates:
            continue
        rows = _get_readable_report_rows(path)
        if rows is not None:
            backfill.append((day, _get_date_verdict(rows)))
    return backfill


def _get_horizon_reports(reports_dir: Path, current_cycle_date: str) -> list[tuple[str, Path]]:
    """(date, path) of the horizon's report dates before the current one, newest first."""
    report_paths = {
        path.name.removeprefix("autoagent-").removesuffix(".json"): path
        for path in reports_dir.glob("autoagent-*.json")
    }
    horizon = sorted(
        (day for day in report_paths if _is_iso_date(day) and day < current_cycle_date),
        reverse=True,
    )[:_ALL_REJECT_HORIZON_DATES]
    return [(day, report_paths[day]) for day in horizon]


def _get_readable_report_rows(path: Path) -> list[tuple[str, str | None]] | None:
    """_get_report_rows of one report; None, named on stderr, when it is unreadable or malformed."""
    try:
        return _get_report_rows(path)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] cycle verdicts: WARN — report {path} "
            f"unreadable or malformed, date left absent: {type(exc).__name__}: "
            f"{str(exc)[:200]}\n"
        )
        return None


def _get_report_rows(path: Path) -> list[tuple[str, str | None]] | None:
    """A report's (status, rationale) rows; None when a patch predates the status field.

    Raises ValueError on a shape no status-bearing report has, so the caller
    names the file instead of deriving a verdict from it.
    """
    patches = json.loads(path.read_text(encoding="utf-8"))["patches"]
    if not isinstance(patches, list):
        raise ValueError("patches is not a list")
    rows: list[tuple[str, str | None]] = []
    for patch in patches:
        if not isinstance(patch, dict):
            raise ValueError("a patch is not an object")
        status, rationale = patch.get("status"), patch.get("rationale")
        if not all(value is None or isinstance(value, str) for value in (status, rationale)):
            raise ValueError("a patch status or rationale is not a string")
        rows.append((status, rationale))
    return rows if all(status for status, _ in rows) else None


def _is_iso_date(text: str) -> bool:
    try:
        return date.fromisoformat(text).isoformat() == text
    except ValueError:
        return False


def _days_since_last_applied(current_cycle_date: str | None) -> int:
    """Whole days between the most recent APPLIED proposal and the current cycle.

    Corroborating crit for the systemic-regression check: a large gap since
    anything actually landed. A row lands on its apply day — the UTC date of
    reviewed_at, which the apply flip stamps — not its cycle_date, which a trialled
    row keeps from its pre-registration weeks earlier; a row with no stamp falls
    back to cycle_date. No applied row ever (fresh DB) → 0 (fail-open:
    absence of history must never fabricate a regression alert). PG unavailable
    / read error / no current date → 0 (same fail-open contract as
    _prior_all_reject_cycle_count).
    """
    if not HAS_PG_LOOP_WRITE or not current_cycle_date:
        return 0

    last_applied = _get_last_applied_date(current_cycle_date)
    if last_applied is None:
        return 0
    try:
        current = date.fromisoformat(str(current_cycle_date))
        last = (
            last_applied
            if isinstance(last_applied, date)
            else date.fromisoformat(str(last_applied))
        )
    except (ValueError, TypeError):
        return 0
    return max((current - last).days, 0)


def _get_last_applied_date(current_cycle_date: str) -> date | str | None:
    """The latest applied row's landing day on or before `current_cycle_date`; None when no
    row lands there or the read fails (fail-open, the failure on stderr)."""
    landed_on = "coalesce((reviewed_at AT TIME ZONE 'UTC')::date, cycle_date)"
    select_sql = (
        f"SELECT max({landed_on}) "
        "FROM core.autoagent_proposals "
        f"WHERE status::text = 'applied' AND {landed_on} <= %s::date"
    )
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (current_cycle_date,))
                row = cur.fetchone()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] days-since-applied: PG read failed — "
            f"fail-open (days=0): {type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None
    return row[0] if row else None


def _all_rejected_this_cycle(report: CycleReport) -> bool:
    """Shared discriminator: this cycle INGESTED input and rejected ALL of it.

    A rejected patch whose OWN rationale classifies non-adjudicating is set aside
    first (_is_non_adjudication_reject) — it is neither output nor a rejection: a
    marker row carries TIMEOUT_BACKOFF_RATIONALE_PREFIX, so the classifier looks
    past it and the back-off marker needs no status carve-out of its own.
    Keys on the rationale, never failure_class: the class is filled only on the
    failure branches while the rationale rides every row. True iff >=1 patch
    remains AND every remaining patch is terminal-negative. A quiet night
    (patches=[] or set-aside-only) is False — the single SoT for the
    "all-reject-this-cycle" precondition both alert_all_reject_streak and
    is_systemic_regression gate on (a 'snoozed'/'pending'/'applied' row is
    non-rejected pipeline output → False, whatever its rationale). 'reverted'
    counts as rejected-equivalent regardless of rationale: a backed-out apply is
    terminal-non-resurrectable, NOT live pipeline output, so it must never
    resurrect the healthy-output claim.
    """
    return _get_report_verdict(report) == CYCLE_VERDICT.EXTENDS


def _get_report_verdict(report: CycleReport) -> str:
    """The in-memory cycle's CYCLE_VERDICT — the state create_cycle_verdicts stores."""
    return _get_date_verdict((patch.status, patch.rationale) for patch in report.patches)


def is_systemic_regression(report: CycleReport) -> bool:
    """True only for a systemic zero-output regression, never a quiet night.

    The discriminator is unchanged from alert_all_reject_streak: this cycle must
    have INGESTED input (a patch carrying a real quality verdict) AND produced
    zero non-rejected output (every such patch 'rejected'). A legitimately quiet
    night (patches=[], or only rejects the classifier reads as non-adjudicating —
    back-off markers, quota, auth, supersede) → False here (caller stays clean
    exit 0). On top of that, ONE of
    two corroborating crits must hold: the all-reject streak reached
    ALL_REJECT_ALERT_THRESHOLD, OR the days-since-last-applied gap exceeds
    DAYS_SINCE_APPLIED_CRIT_THRESHOLD (the slow-bleed leg). The days leg widens
    detection but is AND-gated behind the all-reject-this-cycle precondition, so
    it can NEVER fire on its own during a patches=[] quiet stretch.
    """
    if not _all_rejected_this_cycle(report):
        return False
    streak = _prior_all_reject_cycle_count(report.cycle_date) + 1
    if streak >= ALL_REJECT_ALERT_THRESHOLD:
        return True
    return _days_since_last_applied(report.cycle_date) > DAYS_SINCE_APPLIED_CRIT_THRESHOLD


def alert_all_reject_streak(report: CycleReport) -> None:
    """3-consecutive-all-reject-cycle WARN — stderr + loop event, never silent.

    Fires only when the CURRENT cycle produced >=1 adjudicating proposal and ALL
    of them are 'rejected' AND the prior persisted cycles extend the streak to
    ALL_REJECT_ALERT_THRESHOLD. 'snoozed'/'pending' rows count as non-rejected
    (a queued proposal is still pipeline output) and break the streak whatever
    their rationale; a reject the classifier reads as non-adjudicating counts as
    neither. Precondition Loud-Fail: the alert is the observable surface for a
    systemic reject regression that individual reject rows cannot convey.
    """
    if not _all_rejected_this_cycle(report):
        return

    streak = _prior_all_reject_cycle_count(report.cycle_date) + 1
    if streak < ALL_REJECT_ALERT_THRESHOLD:
        return

    sys.stderr.write(
        f"[daemon-cycle] WARN: all-reject streak — {streak} consecutive cycles "
        f"(threshold {ALL_REJECT_ALERT_THRESHOLD}) produced 0 non-rejected "
        "proposals; the generation pipeline yields nothing actionable (check "
        "classify_patch_area containment + pre-verify); loop event emitted\n"
    )
    # Census class — one row per (cycle instant, daemon-cycle, cause).
    # event_ts is report.generated_at, so two cycles on one calendar day keep two rows.
    _invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": report.generated_at,
                "agent": "daemon-cycle",
                "eval_result": ALL_REJECT_ALERT_EVAL_RESULT,
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": None,
            },
        }
    )


def alert_auth_outage(report: CycleReport, *, skip_loop_emit: bool) -> None:
    """Credential-outage CRIT — stderr line, plus one loop event unless skip_loop_emit.

    Precondition Loud-Fail's second and third legs beside ExitCode.AUTH_OUTAGE;
    the event is census class, one row per (cycle instant, daemon-cycle, cause).
    """
    sys.stderr.write(
        "[daemon-cycle] CRIT: auth outage — cost guard 'infra_fault': a credential "
        "failure (401) stopped this cycle's generation; re-authenticate the claude "
        f"CLI; exit {int(ExitCode.AUTH_OUTAGE)}\n"
    )
    if skip_loop_emit:
        return
    try:
        _invoke_pg_helper(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    "event_ts": report.generated_at,
                    "agent": "daemon-cycle",
                    "eval_result": AUTH_OUTAGE_EVAL_RESULT,
                    "changes_added": 0,
                    "changes_removed": 0,
                    "rice": None,
                    "subject": None,
                },
            }
        )
    except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip; the exit code still reports it
        sys.stderr.write(
            f"[daemon-cycle] WARN: auth-outage loop event lost: {_describe_fault(exc)}\n"
        )


def alert_spend_cap(report: CycleReport) -> None:
    """Spend-cap WARN — one stderr line per cap class (cost guard 'warn') among the patches.

    Exit stays 0: a cap is a real spend signal, not a defect; printed beside an auth-outage CRIT too.
    """
    for failure_class in (FAILURE_CLASS_QUOTA, FAILURE_CLASS_BUDGET):
        count = sum(1 for p in report.patches if p.failure_class == failure_class)
        if count:
            noun = "patch" if count == 1 else "patches"
            sys.stderr.write(
                f"[daemon-cycle] WARN: spend cap — {failure_class} on {count} {noun}; "
                "those patterns generated nothing this cycle\n"
            )


# -- post-apply regression watch (C1, detection-only) ------------------------


def _is_soft_negative_outcome(row: dict) -> bool:
    """Soft-negative for the post-apply regression watch — the shared trigger SoT.

    Thin named wrapper over _pg_learning_dualwrite.is_negative_signal_outcome,
    the same predicate the aggregator emits on, so the watch and the emit
    cannot drift. Beyond the retired hand-built composite this inherits the synthesized-measurement-
    gap carve-out (a completion-synthesized done_with_concerns row is a
    measurement artifact, not a regression signal), the structural review_flag
    carve-out, and the grader_verdict=verified_fail term. Soft keying stays
    deliberate: with no result=fail row among the recorded outcomes,
    hard-failure keying is dead. Reachable only under HAS_PG_OUTCOME_READ (the
    alert gate), where the imported alias is bound.
    """
    return _pg_is_negative_signal_outcome(row)


def _smoothed_soft_negative_rate(rows: list[dict]) -> float:
    """Beta(1,1)-smoothed posterior mean of a window's soft-negative rate.

    Smoothing delegates to confidence.beta_smoothed_rate: an empty window
    degrades to the Beta(1,1) mean 0.5 instead of 0-division.
    """
    negative_count = sum(1 for row in rows if _is_soft_negative_outcome(row))
    return beta_smoothed_rate(negative_count, len(rows))


def _split_outcome_windows(
    rows: list[dict],
    applied_ts: datetime,
) -> tuple[list[dict], list[dict]]:
    """Partition agent outcome rows into (pre, post) windows around the apply.

    A naive record_ts borrows applied_ts's tzinfo (PG returns tz-aware); a
    row without record_ts cannot be placed on either side → skipped.
    """
    pre_rows: list[dict] = []
    post_rows: list[dict] = []
    for row in rows:
        record_ts = row.get("record_ts")
        if record_ts is None:
            continue
        if record_ts.tzinfo is None and applied_ts.tzinfo is not None:
            record_ts = record_ts.replace(tzinfo=applied_ts.tzinfo)
        if record_ts > applied_ts:
            post_rows.append(row)
        else:
            pre_rows.append(row)
    return pre_rows, post_rows


def _fetch_applied_proposals() -> list[tuple] | None:
    """Recently APPLIED proposal rows for the regression watch, newest-first.

    Row: (id, target_agent, cycle_date, reviewed_at, target_file, proposed_diff).
    reviewed_at is the apply-side status-flip timestamp (daemon-apply.sh
    update_db_status) — the pre/post window boundary. Bounded to the outcome
    lookback window (an older apply has no comparable outcome history) with
    LIMIT 50 mirroring _fetch_proposal_history. PG off / read error → None
    (fail-OPEN: a read failure must never fabricate a regression alert).
    """
    if not HAS_PG_LOOP_WRITE:
        return None

    select_sql = (
        "SELECT id, target_agent, cycle_date, reviewed_at, target_file, proposed_diff "
        "FROM core.autoagent_proposals "
        "WHERE status::text = 'applied' AND reviewed_at IS NOT NULL "
        "AND target_agent IS NOT NULL "
        "AND reviewed_at > now() - make_interval(days => %s) "
        "ORDER BY reviewed_at DESC "
        "LIMIT 50"
    )
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (PG_OUTCOME_LOOKBACK_DAYS,))
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] post-apply watch: PG read failed — fail-open "
            f"(no rows): {type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def _backup_subdir_path(cycle_date: object, proposal_id: object) -> Path:
    """Per-proposal agents-bak before-image dir for an applied proposal.

    Derivation parity with daemon-apply.sh: BACKUP_DIR
    (${AUTOAGENT_BACKUP_DIR:-<root>/agents-bak}) + '<cycle>_p<id>'. Existence
    is the caller's check — retention prune may already have dropped the subdir.
    """
    backup_root = os.environ.get("AUTOAGENT_BACKUP_DIR") or str(
        Path(__file__).resolve().parent.parent / "agents-bak"
    )
    return Path(backup_root) / f"{cycle_date}_p{proposal_id}"


def _is_applied_edit_gone(proposed_diff: str | None, target_file: str) -> bool:
    """True iff no added content line of the applied diff remains in the target body.

    Verbatim line match, blank adds ignored (`_added_content_lines`). A diff with
    no added content stays watched — its presence is undecidable. An unreadable or
    non-UTF-8 body holds none of the lines → True, with a named stderr line.
    """
    added = _added_content_lines(proposed_diff or "")
    if not added:
        return False
    target_path = Path(target_file)
    if not target_path.is_absolute():
        target_path = ga_paths.get_base_root() / target_path
    try:
        body_lines = set(_get_diff_lines(target_path.read_bytes().decode("utf-8")))
    except (OSError, UnicodeDecodeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] post-apply watch: target body unreadable — {target_path} "
            f"({type(exc).__name__}); its applied edit counts as gone\n"
        )
        return True
    return not any(line.rstrip("\n") in body_lines for line in added)


def _get_revert_hint(cycle_date: object, proposal_id: object) -> str:
    """WARN tail: the before-image restore path while it exists, else that it was pruned.

    A pruned before-image leaves no file to restore, and a 'reverted' status
    without a restore would record a revert that never happened — so the
    pruned branch names no revert path.
    """
    detection_only = (
        "DETECTION-ONLY — no auto-revert, no status mutation, no safety-queue insert; "
        "loop event emitted"
    )
    backup_subdir = _backup_subdir_path(cycle_date, proposal_id)
    if not backup_subdir.is_dir():
        return (
            "before-image: pruned by agents-bak retention — no file revert path; "
            f"{detection_only}"
        )
    return (
        f"before-image: {backup_subdir}; {detection_only}; revert path (human/CLI): "
        "restore the agent file from the before-image, then psql: "
        "UPDATE core.autoagent_proposals SET status='reverted' "
        f"WHERE id={proposal_id}"
    )


def alert_post_apply_regression() -> None:
    """Post-apply regression watch — DETECTION-ONLY WARN, never a revert (C1).

    Next-cycle step: for each recently applied proposal, the target agent's
    Beta(1,1)-smoothed soft-negative outcome rate BEFORE the apply is compared
    to the rate AFTER it. Both windows read through _pg_read_outcomes_since —
    the shared learning-signal exclusion scope (attribution failures +
    poisoned_window excluded inside the PG helper).
    Degradation (post rate exceeding pre by >= POST_APPLY_REGRESSION_RATE_DELTA
    with post n >= POST_APPLY_REGRESSION_MIN_POST_OBSERVATIONS) emits ONE WARN
    loop event whose stderr line names the proposal id + the agents-bak
    before-image path, or that retention pruned it. A proposal whose added lines
    all left the target body is skipped (_is_applied_edit_gone): the WARN would
    point at an edit no longer there. event_ts keys on the proposal's apply
    timestamp, so the loop-event UPSERT natural key (event_ts, agent,
    eval_result) dedups a same-cycle re-run and every later re-detection into
    a single row.

    Detection-only invariant: zero agent-file writes, zero proposal-status
    mutations, zero safety-queue inserts — the only write is the loop event.
    A human/CLI revert (status 'reverted') is the follow-up the WARN enables,
    never an automatic action — while the before-image exists, the stderr line
    names the concrete path (before-image restore + the status='reverted'
    UPDATE), since no setter exists anywhere in the pipeline. Once set,
    _fetch_applied_proposals' status='applied' predicate drops the row, so the
    WARN stops re-firing.
    """
    if not HAS_PG_LOOP_WRITE or not HAS_PG_OUTCOME_READ or not HAS_CONFIDENCE_LIB:
        return

    applied_rows = _fetch_applied_proposals()
    if not applied_rows:
        return

    lookback_seconds = PG_OUTCOME_LOOKBACK_DAYS * 86400
    for proposal_id, agent, cycle_date, applied_ts, target_file, diff in applied_rows:
        if not agent or applied_ts is None:
            continue
        if _is_applied_edit_gone(diff, target_file):
            continue
        window_rows = _pg_read_outcomes_since(
            applied_ts.timestamp() - lookback_seconds, agent=agent
        )
        pre_rows, post_rows = _split_outcome_windows(window_rows, applied_ts)
        if len(post_rows) < POST_APPLY_REGRESSION_MIN_POST_OBSERVATIONS:
            continue
        pre_rate = _smoothed_soft_negative_rate(pre_rows)
        post_rate = _smoothed_soft_negative_rate(post_rows)
        if post_rate - pre_rate < POST_APPLY_REGRESSION_RATE_DELTA:
            continue

        sys.stderr.write(
            f"[daemon-cycle] WARN: post-apply regression — proposal "
            f"id={proposal_id} agent={agent} soft-negative rate "
            f"pre={pre_rate:.3f} → post={post_rate:.3f} "
            f"(delta >= {POST_APPLY_REGRESSION_RATE_DELTA}, "
            f"post n={len(post_rows)}); {_get_revert_hint(cycle_date, proposal_id)}\n"
        )
        _invoke_pg_helper(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    # Census class, keyed on the apply timestamp → stable dedup
                    # across re-runs. The regression gate reads (event_ts, agent)
                    # back out of this table, so event_ts stays applied_ts.
                    "event_ts": applied_ts.isoformat(),
                    "agent": (agent or "")[:64],  # varchar(64) guard
                    "eval_result": POST_APPLY_REGRESSION_EVAL_RESULT,
                    "changes_added": 0,
                    "changes_removed": 0,
                    "rice": None,
                    "subject": None,
                },
            }
        )


# -- stale pending-proposal regeneration ------------------------------------
#
# A pending proposal's stored diff carries @@ start offsets + context lines
# referencing the agent file as it was when authored. Later file drift shifts
# line numbers, so the stored diff applies at the wrong location — or fails —
# even after count-fixups, because the start offset is now stale. Re-derive the
# diff against the current file via difflib so the drain applies it mid-file,
# not at EOF.


def _diff_context_lines(diff_text: str) -> list[str]:
    """Extract context-line CONTENT (no ' ' prefix) from a unified diff body.

    Context = ' '-prefixed lines inside hunks, excluding file headers, @@ hunk
    headers, +added, -removed, and `\\ No newline` markers. These are the lines
    that MUST exist verbatim in the current file for the stored diff to still
    anchor correctly — the staleness probe.
    """
    out: list[str] = []
    for line in _get_diff_lines(diff_text):
        if line.startswith("--- ") or line.startswith("+++ "):
            continue
        if line.startswith("@@") or line.startswith("\\"):
            continue
        if line.startswith("+") or line.startswith("-"):
            continue
        if line.startswith(" "):
            out.append(line[1:])
    return out


def _diff_applies_to_file(diff_text: str, target_file: Path) -> bool:
    """True iff `git apply --check` returns rc 0 against the CURRENT target file.

    Runs `git -C <target_file.parent> apply --recount --check <tmp>` so the
    diff's relative `+++ b/<basename>` path resolves to THIS file in ITS repo —
    not the daemon's default agents dir. `--recount` lets git tolerate stale @@
    line counts and judge applicability purely on hunk content + offsets, so the
    verdict isolates the "does the patch fit the current file" question (offset
    collision, context drift) from the orthogonal @@-count-syntax question that
    `_validate_unified_diff` / the F2 gate already own.

    Return semantics (stale ⇔ NOT applies):
      - rc 0   → patch applies cleanly here → applies=True
      - rc 1   → "patch does not apply" (context/offset collision — e.g. a
                 sibling proposal already occupies the same @@ region) → False
      - rc 128 → parser-reject / no such file → False
      - other  → conservative non-apply → False

    Edge cases:
      - empty diff → False (nothing applies)
      - target missing → False (caller short-circuits missing→stale upstream)
      - subprocess failure (OSError / timeout) → False (loud-fail: logged here,
        treated as non-applying so the caller re-derives rather than trusting a
        diff we could not verify)
    """
    if not diff_text.strip() or not target_file.exists():
        return False
    repo_dir = target_file.parent
    payload = diff_text if diff_text.endswith("\n") else diff_text + "\n"
    fd, tmp_path = tempfile.mkstemp(prefix="daemon-applycheck-", suffix=".diff")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        try:
            result = subprocess.run(  # nosec — list form, no shell=True
                ["git", "-C", str(repo_dir), "apply", "--recount", "--check", tmp_path],
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            # Loud-fail per self-improve-hygiene: log the named failure, treat as
            # non-applying (→ stale → re-derive) rather than silently swallowing.
            sys.stderr.write(
                f"[daemon-cycle] FU-3 apply-check subprocess failure for "
                f"{target_file.name}: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
            return False
        return result.returncode == 0
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _proposal_diff_is_stale(diff_text: str, target_file: Path) -> bool:
    """True iff the stored diff cannot apply cleanly to the CURRENT file.

    Two independent staleness signals (either ⇒ stale):

      1. Context drift (FU-3 spec, anchor-match < 100%): a context line in the
         stored diff no longer appears verbatim in the current file → the line
         offsets have drifted, so the diff would apply at the wrong location.
      2. Apply failure: the stored diff fails `git apply --check` against the
         CURRENT target file (rc != 0). This catches BOTH:
           - rc=128 — wrong @@ counts / parser-reject authored on an earlier
             cycle (the F2 corruption class, ids 174/184 pattern), AND
           - rc=1   — "patch does not apply": context lines still present but a
             sibling proposal already occupies the same @@ region, so the hunk
             collides (the #173-vs-#178 pattern). Context-match alone (Signal 1)
             does NOT catch this — only an actual apply-check does.
         Either way difflib re-derivation against the current file is the fix.

    Signal (2) is a REAL apply-check (`_diff_applies_to_file`, rc 0 ⇔
    applies) against `target_file`'s own repo — NOT the syntax-only
    `_validate_unified_diff` parser-reject gate, which returns True for rc=1
    and so masks the collision-stale case. The invariant is:
    stale ⇔ NOT (git apply --check rc 0 against the current file).

    Edge cases:
      - target file missing → stale=True (cannot apply against absent file)
      - diff has NO context lines (pure-append at EOF) → context-drift signal
        skipped; apply-check signal still evaluated
      - file read error → stale=True (conservative; surfaced by caller logging)
    """
    if not target_file.exists():
        return True

    # Signal 1 — context drift.
    context = _diff_context_lines(diff_text)
    if context:
        try:
            file_lines = {
                ln.rstrip("\n")
                for ln in _get_diff_lines(target_file.read_bytes().decode("utf-8"))
            }
        except OSError:
            return True
        if any(ctx.rstrip("\n") not in file_lines for ctx in context):
            return True

    # Signal 2 — non-applyable against the CURRENT file (rc != 0 ⇒ stale):
    # rc=1 collision (sibling proposal owns the @@ region) OR rc=128 parser
    # reject (wrong counts). stale ⇔ NOT applies.
    return not _diff_applies_to_file(diff_text, target_file)


def _diff_modifies_out_of_region(diff_text: str, target_file: Path) -> bool:
    """True iff the diff REMOVES a line that lives OUTSIDE every editable region.

    RC3 structural-reachability: a pure-add proposal (no removed lines) is
    in-region-fixable by re-anchoring, but a MODIFY (remove + replace) can only be
    expressed where the removed line actually sits. When that line is outside
    every `<!-- EDITABLE -->` region the landing-zone guard correctly rejects the
    proposal FOREVER (the dev-shell `--external-sources=true` fossil) — the
    add-only synthesis pipeline can never relocate a removal — so the pattern is
    structurally non-auto-fixable, not transiently stale.

    Conservative: returns True only when a removed line UNIQUELY matches an
    out-of-region file line. An ambiguous (multi-match), in-region, or absent
    match is NOT decisive evidence (→ False) so a re-anchorable add is never
    mis-flagged. Missing / unreadable file → False (no evidence).
    """
    _context, _added, removed = _split_fragment_lines(diff_text)
    removed_needles = [r[1:].rstrip("\n") for r in removed if r[1:].strip()]
    if not removed_needles:
        return False  # pure add → re-anchorable, not a structural MODIFY

    if not target_file.exists():
        return False
    try:
        target_lines = _get_diff_lines(target_file.read_bytes().decode("utf-8"))
    except OSError:
        return False

    spans = _editable_spans(target_lines)
    for needle in removed_needles:
        positions = [
            idx
            for idx, line in enumerate(target_lines, start=1)
            if line == needle
        ]
        if len(positions) != 1:
            continue  # ambiguous / absent → not decisive evidence
        if not _anchor_in_editable_region(positions[0], spans):
            return True  # a removal targets a NON-editable line → structural
    return False


def _rederive_diff_against_file(diff_text: str, target_file: Path) -> str:
    """Re-synthesize a stale diff's ADDED lines against the CURRENT file.

    Reuses the existing fragment→diff machinery (`_split_fragment_lines` +
    anchor synthesis + difflib append) but keyed to today's file content, so
    the resulting @@ offsets + context are correct for the current file.

    Path selection (mirrors `_normalize_to_unified_diff`):
      - context anchor still uniquely present + added-only → anchor synthesis
      - otherwise → difflib insert before last EDITABLE:END (or EOF append)

    Returns "" when the file is missing/unreadable or there are no added lines
    (caller treats "" as "cannot regenerate — leave pending diff untouched").
    The output is passed through `_recount_hunk_header` defensively (F2 reuse).
    """
    if not target_file.exists():
        return ""
    try:
        target_lines = target_file.read_text(encoding="utf-8").splitlines(keepends=True)
    except OSError:
        return ""

    context_lines, added_lines, removed_lines = _split_fragment_lines(diff_text)
    if not added_lines:
        return ""
    # A REPLACE diff re-derived through either builder below comes back as a pure
    # append — both take added lines only — so the removal it was written to make
    # disappears. Refuse instead; the caller's existing unrecoverable arm handles "".
    if removed_lines:
        _warn_removal_refusal(
            site="stale re-derivation",
            target_file=target_file,
            removed_count=len(removed_lines),
        )
        return ""

    rel_name = target_file.name
    # Mirror _normalize_to_unified_diff's EDITABLE-region membership guard so a
    # regenerated diff cannot re-fossilize an out-of-region anchor (the FU-3
    # reuse path that reproduced dev-front.md:49). Out-of-region or no resolved
    # anchor → difflib append; region-less file → append (the guard rejects it).
    spans = _editable_spans(target_lines)
    synthetic_anchor = _resolve_in_region_anchor(target_lines, context_lines, spans)
    if synthetic_anchor is not None:
        rebuilt = _build_synthetic_diff_at_anchor(
            rel_name=rel_name,
            target_lines=target_lines,
            anchor_idx=synthetic_anchor,
            context_lines=context_lines,
            added_lines=added_lines,
        )
    else:
        rebuilt = _build_difflib_append_diff(
            rel_name=rel_name,
            target_lines=target_lines,
            added_lines=added_lines,
        )
    # Defensive recount — builders already emit correct counts; this guards
    # against any future builder regression.
    return _recount_hunk_header(rebuilt)


def regenerate_stale_proposals(
    *,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    dry_run: bool = False,
) -> list[dict[str, object]]:
    """FU-3: re-derive every stale pending proposal's diff against today's file.

    For each `core.autoagent_proposals` row with status='pending' whose stored
    diff context no longer 100%-exact-matches its target agent file:
      1. re-derive a correct diff via `_rederive_diff_against_file` (difflib),
      2. validate it through the F2 GATE (`_gate_validated_diff`),
      3. UPDATE only `proposed_diff` (id / pattern_label / cycle_date untouched).

    Does NOT apply the patch — daemon-apply.sh drains pending rows on its own
    next tick. `dry_run=True` performs detection + re-derivation but skips the
    UPDATE (returns the would-be changes for inspection / tests).

    Loud-fail contract (shared-self-improve-hygiene.md): PG errors are NOT swallowed —
    they are logged with a named exception type and re-raised so the caller /
    monitor surfaces the failure (no silent `2>/dev/null` absorption). Per-row
    re-derivation failures (file missing, unrecoverable diff) are logged and
    SKIPPED (row left pending) — one bad row must not abort the whole sweep.

    A row a held live trial names keeps its diff — the trial runs on the stored
    text — and is reported "skipped-in-trial"; once its trial is decided, the next
    sweep takes it back.

    Returns a list of per-row result dicts:
        {id, target_file, action, ...}  where action ∈
        {"regenerated", "skipped-fresh", "skipped-unrecoverable", "skipped-in-trial",
        "dry-run"}.
    """
    if not HAS_PG_LOOP_WRITE:
        # _pg_connect import rides on the same try-block as the loop-write helper.
        sys.stderr.write(
            "[daemon-cycle] FU-3: PG unavailable (psycopg/helper import failed) "
            "— cannot regenerate stale proposals\n"
        )
        raise RuntimeError("FU-3 requires PG (psycopg.connect dbname=glass_atrium)")

    select_sql = (
        f"SELECT id, target_file, proposed_diff, {LIVE_TRIAL.IS_PROPOSAL_IN_TRIAL_SQL} "
        "FROM core.autoagent_proposals "
        "WHERE status = 'pending' AND proposed_diff IS NOT NULL "
        "ORDER BY id"
    )
    update_sql = (
        "UPDATE core.autoagent_proposals SET proposed_diff = %s WHERE id = %s"
    )

    results: list[dict[str, object]] = []
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
                rows = cur.fetchall()
            for row in rows:
                proposal_id, target_file_str, stored_diff = row[0], row[1], row[2]
                if row[3]:
                    results.append(
                        {"id": proposal_id, "target_file": target_file_str,
                         "action": "skipped-in-trial", "reason": "held live trial"}
                    )
                    continue
                if not stored_diff or not str(stored_diff).strip():
                    results.append(
                        {"id": proposal_id, "target_file": target_file_str,
                         "action": "skipped-fresh", "reason": "empty diff"}
                    )
                    continue
                target_file = Path(target_file_str)
                if not _proposal_diff_is_stale(stored_diff, target_file):
                    results.append(
                        {"id": proposal_id, "target_file": target_file_str,
                         "action": "skipped-fresh"}
                    )
                    continue

                rederived = _rederive_diff_against_file(stored_diff, target_file)
                gated = _gate_validated_diff(rederived, target_file) if rederived else ""
                if not gated.strip():
                    sys.stderr.write(
                        f"[daemon-cycle] FU-3: id={proposal_id} "
                        f"{target_file.name} stale but unrecoverable — left "
                        f"pending (no valid re-derivation)\n"
                    )
                    results.append(
                        {"id": proposal_id, "target_file": target_file_str,
                         "action": "skipped-unrecoverable"}
                    )
                    continue

                if dry_run:
                    results.append(
                        {"id": proposal_id, "target_file": target_file_str,
                         "action": "dry-run", "new_diff": gated}
                    )
                    continue

                # UPDATE proposed_diff only — id / pattern_label / cycle_date
                # / status all untouched (still pending for the next drain).
                with conn.cursor() as cur:
                    cur.execute(update_sql, (gated, proposal_id))
                results.append(
                    {"id": proposal_id, "target_file": target_file_str,
                     "action": "regenerated"}
                )
                sys.stderr.write(
                    f"[daemon-cycle] FU-3: id={proposal_id} {target_file.name} "
                    f"diff regenerated against current file (was stale)\n"
                )
            if not dry_run:
                conn.commit()
    except Exception as exc:  # noqa: BLE001 — loud-fail: log named + re-raise
        sys.stderr.write(
            f"[daemon-cycle] FU-3 ERROR (PG): {type(exc).__name__}: "
            f"{str(exc)[:200]}\n"
        )
        raise

    regenerated = sum(1 for r in results if r["action"] in {"regenerated", "dry-run"})
    sys.stderr.write(
        f"[daemon-cycle] FU-3 sweep: {regenerated}/{len(results)} stale "
        f"proposals re-derived{' (dry-run)' if dry_run else ''}\n"
    )
    return results


# -- P2c: auth-failure mislabel backfill ------------------------------------
#
# The auth classifier (FAILURE_CLASS_AUTH / parse_mode='auth-failure') landed in
# the codebase AFTER the 06-20..23 cycles persisted, so a 401 that day fell
# through the GENERIC non-zero branch → haiku_status='skipped:empty-or-error',
# rationale='haiku non-zero exit 1'. Forward detection is already correct (no
# detection-code change); this is a one-shot, EVIDENCE-GATED, IDEMPOTENT backfill
# of the historically mislabeled rows ONLY.

# The mislabel state to repair + the generic-non-zero rationale prefix that the
# pre-classifier 401 fell through to (the prefix excludes timeout/quota rows).
_MISLABELED_AUTH_HAIKU_STATUS = "skipped:empty-or-error"
_GENERIC_NONZERO_RATIONALE_PREFIX = "haiku non-zero exit"
# Post-backfill values written TOGETHER (haiku_status + rationale prefix is
# load-bearing for the kill-streak consumer; cost_guard_state flags infra fault).
_BACKFILL_AUTH_HAIKU_STATUS = "skipped:auth"
_BACKFILL_AUTH_COST_GUARD = "infra_fault"
# Haiku-failure-log header parse (see the failure-log writer's body shape:
# `cycle_date=<d> agent=<a> attempt=<n>` then `returncode=<rc> ...`).
_LOG_META_RE = re.compile(r"cycle_date=(?P<date>\S+)\s+agent=(?P<agent>\S+)\s+attempt=")
_LOG_RC_RE = re.compile(r"returncode=(?P<rc>-?\d+)")


def _parse_haiku_failure_log_meta(content: str) -> tuple[str, str, str]:
    """Extract (cycle_date, agent, returncode) from a haiku-failure log header.

    Each component is '' when unparseable. Pure, no side effects.
    """
    meta = _LOG_META_RE.search(content)
    cycle_date = meta.group("date") if meta else ""
    agent = meta.group("agent") if meta else ""
    rc_match = _LOG_RC_RE.search(content)
    returncode = rc_match.group("rc") if rc_match else ""
    return cycle_date, agent, returncode


def _collect_auth_failure_evidence(
    log_dir: Path,
) -> dict[tuple[str, str], list[tuple[Path, str]]]:
    """Map (cycle_date, agent) → matched 401 failure-log (path, returncode) list.

    ONLY logs whose body carries a 401/credential signature (`_detect_auth_failure`)
    are recorded — a quota ('Limit reached') or transient (529 Overloaded) log for
    the same agent/day is correctly EXCLUDED, so the backfill never relabels a
    non-auth failure. Uses the ACTUAL matched file paths (no '2x' glob placeholder).
    A per-file read error is logged (loud, named) and skipped — one unreadable log
    must not abort the scan.
    """
    evidence: dict[tuple[str, str], list[tuple[Path, str]]] = defaultdict(list)
    if not log_dir.is_dir():
        return {}
    for log_path in sorted(log_dir.glob("*.log")):
        try:
            content = log_path.read_text(encoding="utf-8")
        except OSError as exc:
            sys.stderr.write(
                f"[daemon-cycle] P2c: cannot read failure log {log_path.name}: "
                f"{type(exc).__name__}: {str(exc)[:160]}\n"
            )
            continue
        if not _detect_auth_failure(content, ""):
            continue
        cycle_date, agent, returncode = _parse_haiku_failure_log_meta(content)
        if not cycle_date or not agent:
            continue
        evidence[(cycle_date, agent)].append((log_path, returncode))
    return dict(evidence)


def _auth_backfill_decision(
    *,
    haiku_status: str,
    rationale: str,
    cycle_date: str,
    target_agent: str,
    evidence: dict[tuple[str, str], list[tuple[Path, str]]],
) -> list[tuple[Path, str]] | None:
    """Decide whether a proposal row is an auth-mislabel backfill target.

    Returns the matched 401 log evidence when the row qualifies, else None.
    IDEMPOTENT BY CONSTRUCTION: a row already carrying the post-backfill
    haiku_status ('skipped:auth') fails the mislabel gate, so a second pass is a
    no-op. Strict, conservative gating — ALL must hold:
      - currently the GENERIC-non-zero MISLABEL state (haiku_status ==
        'skipped:empty-or-error' AND rationale starts with 'haiku non-zero exit'
        — the branch that swallowed the 401; excludes timeout/quota rationales), AND
      - per-row 401 log evidence exists for this exact (cycle_date, agent).
    """
    if haiku_status != _MISLABELED_AUTH_HAIKU_STATUS:
        return None
    if not rationale.startswith(_GENERIC_NONZERO_RATIONALE_PREFIX):
        return None
    return evidence.get((cycle_date, target_agent))


def _build_auth_backfill_rationale(evidence_paths: list[tuple[Path, str]]) -> str:
    """Construct the post-backfill rationale (auth-prefixed, redacted).

    MUST start with 'haiku auth failure' so `classify_failure_rationale` maps the
    row to FAILURE_CLASS_AUTH (the prefix is load-bearing for the kill-streak
    consumer). The matched 401-log basenames are cited for provenance; the whole
    string is run through `redact_secrets` defensively (a 401 stream can echo a
    token).
    """
    returncode = next((rc for _, rc in evidence_paths if rc), "")
    rc_suffix = f" (returncode={returncode})" if returncode else ""
    names = ", ".join(p.name for p, _ in evidence_paths) or "n/a"
    rationale = (
        f"haiku auth failure (401/credential){rc_suffix}; backfilled (P2c) from "
        f"per-row 401 log evidence: {names}"
    )
    return redact_secrets(rationale)


def backfill_auth_mislabeled_proposals(
    *,
    log_dir: Path = HAIKU_FAILURE_LOG_DIR,
    dry_run: bool = False,
) -> list[dict[str, object]]:
    """P2c: relabel auth-mislabeled proposal rows from per-row 401 log evidence.

    For each row in the generic-non-zero MISLABEL state that has a matching 401
    failure log (per-row (cycle_date, agent) evidence), set TOGETHER:
      haiku_status     → 'skipped:auth'
      rationale        → auth-prefixed + redacted (classify_failure_rationale →
                         FAILURE_CLASS_AUTH; the prefix is load-bearing)
      cost_guard_state → 'infra_fault'
    Rows WITHOUT 401 evidence (06-20/21 and older empty-or-error / timeout rows)
    are left UNTOUCHED (conservative — evidence-gated, not a defect). Re-run-safe:
    the SELECT gates on the mislabel haiku_status, so a second run selects 0 rows
    (and `_auth_backfill_decision` is itself idempotent).

    Loud-fail (shared-self-improve-hygiene): a PG error is logged with a named
    type and re-raised (NO 2>/dev/null / || true absorption); `_main` maps it to
    ExitCode.BACKFILL_PG. `dry_run=True` performs evidence collection + row
    selection but skips the UPDATE (returns the would-be changes for inspection).

    Returns per-row before/after result dicts for reporting.
    """
    evidence = _collect_auth_failure_evidence(log_dir)
    if not evidence:
        sys.stderr.write(
            "[daemon-cycle] P2c: no 401 failure-log evidence found under "
            f"{log_dir} — nothing to backfill\n"
        )
        return []

    if not HAS_PG_LOOP_WRITE:
        sys.stderr.write(
            "[daemon-cycle] P2c: PG unavailable (psycopg/helper import failed) "
            "— cannot backfill auth-mislabeled proposals\n"
        )
        raise RuntimeError(
            "P2c backfill requires PG (psycopg.connect dbname=glass_atrium)"
        )

    select_sql = (
        "SELECT id, cycle_date, target_agent, haiku_status, rationale, "
        "cost_guard_state "
        "FROM core.autoagent_proposals "
        "WHERE haiku_status = %s AND rationale LIKE %s "
        "ORDER BY cycle_date, target_agent, id"
    )
    update_sql = (
        "UPDATE core.autoagent_proposals "
        "SET haiku_status = %s, rationale = %s, cost_guard_state = %s "
        "WHERE id = %s"
    )

    results: list[dict[str, object]] = []
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    select_sql,
                    (
                        _MISLABELED_AUTH_HAIKU_STATUS,
                        f"{_GENERIC_NONZERO_RATIONALE_PREFIX}%",
                    ),
                )
                rows = cur.fetchall()
            for row in rows:
                pid, cycle_date_val, agent = row[0], row[1], row[2]
                before_status, before_rationale, before_guard = row[3], row[4], row[5]
                cycle_date_str = (
                    cycle_date_val.isoformat()
                    if isinstance(cycle_date_val, date)
                    else str(cycle_date_val)
                )
                matched = _auth_backfill_decision(
                    haiku_status=str(before_status or ""),
                    rationale=str(before_rationale or ""),
                    cycle_date=cycle_date_str,
                    target_agent=str(agent or ""),
                    evidence=evidence,
                )
                if not matched:
                    # No per-row 401 evidence → leave untouched (conservative).
                    continue
                new_rationale = _build_auth_backfill_rationale(matched)
                results.append(
                    {
                        "id": pid,
                        "cycle_date": cycle_date_str,
                        "target_agent": str(agent or ""),
                        "before_haiku_status": str(before_status or ""),
                        "after_haiku_status": _BACKFILL_AUTH_HAIKU_STATUS,
                        "before_cost_guard_state": str(before_guard or ""),
                        "after_cost_guard_state": _BACKFILL_AUTH_COST_GUARD,
                        "before_rationale": str(before_rationale or ""),
                        "after_rationale": new_rationale,
                        "evidence_logs": [p.name for p, _ in matched],
                        "action": "dry-run" if dry_run else "backfilled",
                    }
                )
                if not dry_run:
                    with conn.cursor() as cur:
                        cur.execute(
                            update_sql,
                            (
                                _BACKFILL_AUTH_HAIKU_STATUS,
                                new_rationale,
                                _BACKFILL_AUTH_COST_GUARD,
                                pid,
                            ),
                        )
                sys.stderr.write(
                    f"[daemon-cycle] P2c: id={pid} {cycle_date_str}/{agent} "
                    f"{before_status} → {_BACKFILL_AUTH_HAIKU_STATUS} "
                    f"(evidence: {', '.join(p.name for p, _ in matched)})"
                    f"{' [dry-run]' if dry_run else ''}\n"
                )
            if not dry_run:
                conn.commit()
    except Exception as exc:  # noqa: BLE001 — loud-fail: log named + re-raise
        sys.stderr.write(
            f"[daemon-cycle] P2c ERROR (PG): {type(exc).__name__}: "
            f"{str(exc)[:200]}\n"
        )
        raise

    sys.stderr.write(
        f"[daemon-cycle] P2c backfill: {len(results)} row(s) "
        f"{'would be ' if dry_run else ''}relabeled skipped:auth\n"
    )
    return results


# Unadjudicated backfill: relabels stored non-verdict 'rejected' rows to 'unadjudicated' —
# rows written before the label existed, plus the updater's unlanded rows. Writes status
# only, so the stored actor survives; every gate before the first connection needs none.
_UNADJUDICATED_BACKFILL_PAGE_SIZE = 500
_UNADJUDICATED_BACKFILL_LOG = "[daemon-cycle] unadjudicated backfill"
_INSTALL_DB_NAME = "glass_atrium"
_OPERATOR_ACTOR = "monitor-user"
_UPDATER_RESOLVED_GAP_ACTOR = "updater-resolved-gap"
_CYCLE_PROCESS_PATHS = ("autoagent/daemon-cycle.sh", "autoagent/daemon_cycle.py")
_UNADJUDICATED_SELECT_SQL = (
    "SELECT id, rationale, reviewed_by FROM core.autoagent_proposals "
    "WHERE status = 'rejected' AND id > %s ORDER BY id LIMIT %s"
)


def backfill_unadjudicated_proposals(reports_dir: Path) -> int:
    """Relabel non-verdict 'rejected' rows once the caller-held lock and every gate allow.

    Gates in order: DB target, process listing, lock held by an ancestor, no live
    cycle process, PG helper import, label present. Returns the `_main` exit code;
    every non-zero leaves the re-arm marker and the completion record as found.
    """
    deferral = _get_backfill_deferral(reports_dir)
    if deferral is not None:
        return deferral
    try:
        with _pg_connect() as conn:
            label_state = get_proposal_status_label_state(conn)
            if label_state != "present":
                _write_backfill_line(f"deferred — 'unadjudicated' label {label_state}")
                return ExitCode.BACKFILL_DEFERRED
            relabeled = _relabel_unadjudicated_rows(conn)
            conn.commit()
    except Exception as exc:  # noqa: BLE001 — any PG fault → named exit 7, nothing marked done
        _write_backfill_line(f"aborted (PG): {type(exc).__name__}: {str(exc)[:200]}")
        return ExitCode.BACKFILL_PG
    return _complete_backfill(reports_dir, relabeled)


def _get_backfill_deferral(reports_dir: Path) -> int | None:
    """Exit code of the first connection-free gate that refuses, else None."""
    db_name = os.environ.get("GA_DB_NAME") or _INSTALL_DB_NAME
    if db_name != _INSTALL_DB_NAME:
        _write_backfill_line(f"deferred — GA_DB_NAME={db_name!r} is not {_INSTALL_DB_NAME}")
        return ExitCode.BACKFILL_DEFERRED
    process_deferral = _get_process_deferral(reports_dir)
    if process_deferral is not None:
        return process_deferral
    if not HAS_PG_LOOP_WRITE:
        _write_backfill_line(f"aborted — PG helper import failed: {_PG_LOOP_IMPORT_EXC!r}")
        return ExitCode.BACKFILL_PG
    return None


def _get_process_deferral(reports_dir: Path) -> int | None:
    """Listing → lock held by an ancestor → no live cycle process; the first refusal's exit code."""
    listing = _get_process_listing()
    if listing is None:
        return ExitCode.BACKFILL_DEFERRED
    ancestors = _get_ancestor_pids(listing)
    if ancestors is None:
        _write_backfill_line("deferred — own pid absent from the ps listing")
        return ExitCode.BACKFILL_DEFERRED
    lock_pid = _get_lock_holder_pid(reports_dir / ".apply-lock" / "pid")
    if lock_pid not in ancestors:
        _write_backfill_line(f"refused — {reports_dir}/.apply-lock not held by this mode's caller")
        return ExitCode.BACKFILL_LOCK_NOT_HELD
    cycle_pid = _find_live_cycle_pid(listing, ancestors)
    if cycle_pid is not None:
        _write_backfill_line(f"deferred — live cycle process pid={cycle_pid}")
        return ExitCode.BACKFILL_DEFERRED
    return None


def _get_process_listing() -> dict[int, tuple[int, str]] | None:
    """`ps -A` as pid → (ppid, args); None, with a named line, when it fails or does not parse."""
    ps_bin = os.environ.get("AUTOAGENT_PS_BIN", "ps")
    try:
        proc = subprocess.run(
            [ps_bin, "-A", "-o", "pid=", "-o", "ppid=", "-o", "args="],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=10, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        _write_backfill_line(f"deferred — ps listing failed: {type(exc).__name__}: {exc}")
        return None
    if proc.returncode != 0:
        _write_backfill_line(f"deferred — ps listing failed: rc={proc.returncode}")
        return None
    return _parse_process_listing(proc.stdout)


def _parse_process_listing(stdout: str) -> dict[int, tuple[int, str]] | None:
    listing: dict[int, tuple[int, str]] = {}
    for line in stdout.splitlines():
        if not line.strip():
            continue
        fields = line.split(None, 2)
        if len(fields) < 2 or not fields[0].isdigit() or not fields[1].isdigit():
            _write_backfill_line(f"deferred — ps listing unparseable: {line[:80]!r}")
            return None
        listing[int(fields[0])] = (int(fields[1]), fields[2] if len(fields) > 2 else "")
    return listing


def _get_ancestor_pids(listing: dict[int, tuple[int, str]]) -> set[int] | None:
    """This process and every ancestor the listing names; None when it lacks this process."""
    pid = os.getpid()
    if pid not in listing:
        return None
    chain: set[int] = set()
    while pid in listing and pid not in chain:
        chain.add(pid)
        pid = listing[pid][0]
    return chain


def _get_lock_holder_pid(pid_file: Path) -> int | None:
    try:
        text = pid_file.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return int(text) if text.isdigit() else None


def _find_live_cycle_pid(listing: dict[int, tuple[int, str]], ancestors: set[int]) -> int | None:
    for pid, (_ppid, args) in sorted(listing.items()):
        if pid not in ancestors and any(path in args for path in _CYCLE_PROCESS_PATHS):
            return pid
    return None


def _relabel_unadjudicated_rows(conn: object) -> int:
    """Keyset-page the 'rejected' rows by id and relabel the targets; returns the count."""
    update_sql = (
        f"UPDATE core.autoagent_proposals SET status = {_PG_PROPOSAL_STATUS_SQL} "
        "WHERE id = ANY(%s) AND status = 'rejected'"
    )
    relabeled, after_id = 0, 0
    while True:
        with conn.cursor() as cur:
            cur.execute(_UNADJUDICATED_SELECT_SQL, (after_id, _UNADJUDICATED_BACKFILL_PAGE_SIZE))
            page = cur.fetchall()
        if not page:
            return relabeled
        after_id = page[-1][0]
        ids = [row[0] for row in page if _is_unadjudicated_backfill_target(row[1], row[2])]
        if ids:
            with conn.cursor() as cur:
                cur.execute(update_sql, ("unadjudicated", ids))
                relabeled += cur.rowcount


def _is_unadjudicated_backfill_target(rationale: str | None, reviewed_by: str | None) -> bool:
    """An operator verdict never; an unlanded updater row always; else a non-verdict rationale."""
    if reviewed_by == _OPERATOR_ACTOR:
        return False
    if reviewed_by == _UPDATER_RESOLVED_GAP_ACTOR:
        return True
    return classify_failure_rationale(rationale or "") in _NON_ADJUDICATION_CLASSES


def _complete_backfill(reports_dir: Path, relabeled: int) -> int:
    """Record the committed run (temp + rename), then drop the re-arm marker."""
    record = reports_dir / ".unadjudicated-backfill-done"
    payload = {"relabeled": relabeled, "written_at": datetime.now(timezone.utc).isoformat()}
    try:
        tmp = record.with_name(f"{record.name}.tmp.{os.getpid()}")
        tmp.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        tmp.replace(record)
        (reports_dir / ".unadjudicated-backfill-pending").unlink(missing_ok=True)
    except OSError as exc:
        _write_backfill_line(
            f"committed {relabeled} row(s), but the record or marker write failed "
            f"(re-run retries it): {type(exc).__name__}: {exc}"
        )
        return ExitCode.BACKFILL_RECORD_FAILED
    _write_backfill_line(f"committed — {relabeled} row(s) relabeled unadjudicated")
    return 0


def _write_backfill_line(message: str) -> None:
    sys.stderr.write(f"{_UNADJUDICATED_BACKFILL_LOG}: {message}\n")


# -- single-proposal regen + validity gate (accept path) --------------------
#
# Accept path: user-accept → regen stale diff → validity check (pre_verify) →
# apply. Where regenerate_stale_proposals sweeps everything, this regenerates +
# re-verifies only the id=N proposal and reports what daemon-apply.sh should act on.
#
# 4-way action (orchestrator/daemon-apply.sh branches on it):
#   regenerated     — re-derived diff + pre_verify PASS (apply target)
#   already_applied — change already present in the current file (pre-committed)
#                     → caller marks the row applied (avoids pending fossilization)
#   invalid         — re-derived but pre_verify FAIL (do not apply, report failure)
#   unrecoverable   — Haiku/difflib produced no landable diff / file missing / no rows

# Added-line noise ignored in the already_applied check — pure whitespace adds are meaningless.
_REGEN_BLANK_ADDED_RE = re.compile(r"^\+\s*$")


def _added_content_lines(diff_text: str) -> list[str]:
    """Non-blank content lines from the stored diff's ADDED lines, '+' stripped.

    Takes the added result of `_split_fragment_lines` (prefix '+' retained) and
    keeps only meaningful added content. Pure whitespace adds are excluded as
    already_applied noise — blank adds must not sway the 'already applied' verdict.
    """
    _, added, _ = _split_fragment_lines(diff_text)
    out: list[str] = []
    for line in added:
        if _REGEN_BLANK_ADDED_RE.match(line):
            continue
        out.append(line[1:] if line.startswith("+") else line)
    return out


def _stored_diff_already_applied(diff_text: str, target_file: Path) -> bool:
    """True iff the stored diff's added content is ALREADY present in the file.

    If the same change was previously applied+committed and is already in the file,
    re-deriving is pointless → caller should mark the row applied, not fossilize it
    at pending. Verdict:

      - 1+ added content line (whitespace excluded) exists AND
      - every added content line is present verbatim in the current file

    Edge:
      - file missing → False (not already_applied — that's the unrecoverable area)
      - 0 added content lines (pure delete/whitespace) → False (undecidable)
      - file read failure → False (conservative; caller logs)
    """
    if not target_file.exists():
        return False
    added = _added_content_lines(diff_text)
    if not added:
        return False
    try:
        file_lines = {
            ln.rstrip("\n")
            for ln in _get_diff_lines(target_file.read_bytes().decode("utf-8"))
        }
    except OSError:
        return False
    return all(line.rstrip("\n") in file_lines for line in added)


@dataclass(frozen=True)
class SingleRegenResult:
    """Single-proposal regen+validate result (source-of-truth for the stdout JSON)."""

    proposal_id: int
    action: Literal["regenerated", "already_applied", "unrecoverable", "invalid", "in_trial"]
    preverify_passed: bool | None
    preverify_axes: dict[str, bool] | None
    reason: str
    # Diff to UPDATE (filled only when regenerated + not dry_run — internal use).
    new_diff: str = ""

    def to_payload(self) -> dict[str, object]:
        """Machine payload for the orchestrator (daemon-apply.sh). Excludes new_diff."""
        return {
            "proposal_id": self.proposal_id,
            "action": self.action,
            "preverify_passed": self.preverify_passed,
            "preverify_axes": self.preverify_axes,
            "reason": self.reason,
        }


def _classify_single_regen(
    *,
    proposal_id: int,
    stored_diff: str,
    target_file: Path,
    pattern: Pattern,
    skip_pre_verify: bool,
    claude_bin: str,
) -> SingleRegenResult:
    """Pure-ish classifier: stored diff + current file → SingleRegenResult.

    PG-independent — decides the action from fetched row data only (testability).
    Only run_pre_verify is an external call (Haiku), monkeypatched in unit tests.

    Classification order (early-return):
      1. file missing → unrecoverable
      2. stored diff's added content already in file → already_applied
      3. re-derive (difflib) + F2 GATE → empty → unrecoverable
      4. run_pre_verify on the re-derived diff → PASS → regenerated / FAIL → invalid
    """
    if not target_file.exists():
        return SingleRegenResult(
            proposal_id=proposal_id,
            action="unrecoverable",
            preverify_passed=None,
            preverify_axes=None,
            reason=f"target file missing: {target_file}",
        )

    # already_applied — change already in the current file (no re-derive needed).
    if _stored_diff_already_applied(stored_diff, target_file):
        return SingleRegenResult(
            proposal_id=proposal_id,
            action="already_applied",
            preverify_passed=None,
            preverify_axes=None,
            reason="added content already present in current file (applied earlier)",
        )

    # Re-derive + count gate — unrecoverable if no landable diff results.
    rederived = _rederive_diff_against_file(stored_diff, target_file)
    gated = _gate_validated_diff(rederived, target_file) if rederived else ""
    if not gated.strip():
        return SingleRegenResult(
            proposal_id=proposal_id,
            action="unrecoverable",
            preverify_passed=None,
            preverify_axes=None,
            reason="no landable diff after difflib re-derivation + F2 gate",
        )

    # Validity check on the re-derived diff (4-axis C1-C4 gate).
    patch = PatchProposal(
        target_file=str(target_file),
        rationale=f"FU-3 single-regen for proposal {proposal_id} ({pattern.label})",
        proposed_diff=gated,
        touched_frontmatter=False,
        estimated_added_lines=len(_added_content_lines(gated)),
        raw_response="",
        parse_mode="strict",
    )
    verdict = run_pre_verify(
        patch, pattern, claude_bin=claude_bin, skip_pre_verify=skip_pre_verify
    )
    if verdict.passed:
        return SingleRegenResult(
            proposal_id=proposal_id,
            action="regenerated",
            preverify_passed=True,
            preverify_axes=dict(verdict.axes) if verdict.axes else None,
            reason="re-derived diff passed pre-verify (C1-C4)",
            new_diff=gated,
        )
    return SingleRegenResult(
        proposal_id=proposal_id,
        action="invalid",
        preverify_passed=False,
        preverify_axes=dict(verdict.axes) if verdict.axes else None,
        # The second sink of the same LLM-authored rationale: `reason` reaches an
        # operator through a one-line stderr record in run_single_regen (the
        # to_payload JSON path escapes for itself). Flatten BEFORE the 200-char
        # slice so the budget buys content rather than whitespace.
        reason=(
            f"re-derived diff FAILED pre-verify: "
            f"{flatten_log_field(verdict.status, default='(unreported)')} — "
            f"{flatten_log_field(verdict.rationale, default='(none reported)')[:200]}"
        ),
    )


def regenerate_single_proposal(
    proposal_id: int,
    *,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    dry_run: bool = False,
    skip_pre_verify: bool = False,
    claude_bin: str = CLAUDE_BIN,
) -> SingleRegenResult:
    """FU-3 single-proposal: regen + validate ONE pending/rejected proposal by id.

    Accept-path foundation — re-derives only the id=N proposal against the current
    file, checks validity via pre_verify, and returns what daemon-apply.sh should
    act on. Reuses the sweep's per-row logic (staleness/re-derive/gate) for one id.

    Steps:
      1. Fetch the id=N row from PG (id/target_file/target_agent/pattern_label/
         cycle_date/proposed_diff) — row absent → unrecoverable.
      2. a row a held live trial names → in_trial, no UPDATE (the trial runs on
         the stored diff); otherwise _classify_single_regen decides the action
         (already_applied/regenerated/invalid/unrecoverable).
      3. action=regenerated AND not dry_run → UPDATE proposed_diff only
         (status/pattern_label/cycle_date unchanged — daemon-apply.sh drains the apply).
         already_applied/invalid/unrecoverable → no UPDATE.

    `dry_run=True` → detection + verdict only, skip the PG UPDATE.

    Loud-fail: PG errors are logged via named exception + re-raised. PG unavailable
    → RuntimeError (no silent absorption).

    Returns:
        SingleRegenResult — .to_payload() is the stdout JSON.
    """
    if not HAS_PG_LOOP_WRITE:
        sys.stderr.write(
            "[daemon-cycle] FU-3 single: PG unavailable (psycopg/helper import "
            f"failed) — cannot regenerate proposal {proposal_id}\n"
        )
        raise RuntimeError("FU-3 single requires PG (psycopg.connect dbname=glass_atrium)")

    select_sql = (
        "SELECT id, target_file, target_agent, pattern_label, cycle_date, "
        f"proposed_diff, {LIVE_TRIAL.IS_PROPOSAL_IN_TRIAL_SQL} "
        "FROM core.autoagent_proposals WHERE id = %s"
    )
    update_sql = (
        "UPDATE core.autoagent_proposals SET proposed_diff = %s WHERE id = %s"
    )

    try:
        # Short read-tx — fetch the row, then RELEASE the connection before the
        # ~90s LLM subprocess so the conn never sits idle-in-transaction holding
        # the SELECT's ACCESS SHARE lock / pinning the snapshot horizon.
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    select_sql, (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION, proposal_id)
                )
                row = cur.fetchone()

        if row is None:
            sys.stderr.write(
                f"[daemon-cycle] FU-3 single: id={proposal_id} not found\n"
            )
            return SingleRegenResult(
                proposal_id=proposal_id,
                action="unrecoverable",
                preverify_passed=None,
                preverify_axes=None,
                reason=f"proposal id {proposal_id} not found in PG",
            )

        if row[6]:
            sys.stderr.write(
                f"[daemon-cycle] FU-3 single: id={proposal_id} action=in_trial "
                "(no UPDATE) — a held live trial runs on the stored diff\n"
            )
            return SingleRegenResult(
                proposal_id=proposal_id,
                action="in_trial",
                preverify_passed=None,
                preverify_axes=None,
                reason=f"proposal id {proposal_id} is in a held live trial",
            )

        target_file_str = row[1]
        target_agent = row[2] or Path(str(target_file_str)).stem
        pattern_label = row[3] or ""
        cycle_date = row[4]
        stored_diff = row[5] or ""
        target_file = Path(str(target_file_str))

        # Minimal Pattern required by run_pre_verify (only agent/label used in the prompt).
        pattern = Pattern(
            date=str(cycle_date) if cycle_date else "",
            label=pattern_label,
            frequency="",
            agent=target_agent,
            status="",
            tier="",
            raw_line="",
        )

        # No-conn LLM call — _classify_single_regen is PG-independent (the ~90s
        # Haiku pre-verify subprocess runs here with no open transaction).
        result = _classify_single_regen(
            proposal_id=proposal_id,
            stored_diff=stored_diff,
            target_file=target_file,
            pattern=pattern,
            skip_pre_verify=skip_pre_verify,
            claude_bin=claude_bin,
        )

        if result.action == "regenerated" and not dry_run:
            # Short write-tx — reopen for the UPDATE only.
            with _pg_connect() as conn:
                with conn.cursor() as cur:
                    cur.execute(update_sql, (result.new_diff, proposal_id))
                conn.commit()
            sys.stderr.write(
                f"[daemon-cycle] FU-3 single: id={proposal_id} "
                f"{target_file.name} diff regenerated + pre-verify PASS → "
                f"proposed_diff UPDATEd (pending for drain)\n"
            )
        else:
            sys.stderr.write(
                f"[daemon-cycle] FU-3 single: id={proposal_id} "
                f"{target_file.name} action={result.action} "
                f"(no UPDATE{' — dry-run' if dry_run else ''}) — {result.reason}\n"
            )
    except Exception as exc:  # noqa: BLE001 — loud-fail: log named + re-raise
        sys.stderr.write(
            f"[daemon-cycle] FU-3 single ERROR (PG) id={proposal_id}: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        raise

    return result


# -- Same-agent supersede (prior cycle, and same-cycle label drift) --------


# Head of every supersede rationale. classify_failure_rationale prefix-tests
# against this name and the monitor reject-bucket route stores it as a LIKE
# marker, so a variant tail is composed ONTO the head, never substituted for it.
_SUPERSEDE_REASON = "superseded by fresher per-agent proposal"

_SUPERSEDE_REASON_CROSS_DAY = (
    f"{_SUPERSEDE_REASON} (current-file-anchored, previous calendar day data)"
)
# A same-cycle row is superseded because its label drifted, not because its data
# is a day old — the cross-day tail would be a false claim on it.
_SUPERSEDE_REASON_SAME_CYCLE = (
    f"{_SUPERSEDE_REASON} (current-file-anchored, same-cycle label drift)"
)

# Actor token from the closed set declared at monitor/prisma/schema.prisma →
# AutoagentProposal.reviewedBy. Its own token, never a review one: these rows were
# terminated for duplicate accumulation, never adjudicated.
_SUPERSEDE_ACTOR = "daemon-cycle-supersede"


def supersede_prior_pending_for_agent(
    target_agent: str,
    target_file: str,
    *,
    cycle_date: str,
    pattern_label: str,
    candidate_tier: str = "",
) -> int:
    """Terminate the same agent's OTHER pending proposals → 'unadjudicated'.

    One proposal per agent per cycle — but a leftover same-agent PENDING row
    re-accumulates backlog across multiple rows. The new proposal has fresher
    data + current-file anchoring, so supersede (transition to unadjudicated) the
    others to block same-agent duplicate accumulation.

    The run's OWN row is excluded by the (cycle_date, pattern_label, target_file)
    identity its push will update. The FU-1 dedup key cannot do that work: this
    statement never touches cycle_date, so two runs sharing a cycle_date would
    otherwise terminalize each other's still-pending row — a proposal that should
    have applied. Everything else still transitions, including a same-cycle row
    under a drifted label.

    A supersede is not a gate verdict, so the row takes 'unadjudicated' +
    rationale + the supersede actor; on a schema without that label the shared
    status fragment stores 'rejected' and the backfill relabels it. The stamp is
    per row: the run's own cycle date carries the same-cycle tail, an older row
    the cross-day tail.

    A row a held live trial names is never terminated: the trial runs on that row.
    An ``auto`` candidate (one bound to its own pre-registration) terminates only
    ``auto`` rows, sparing the human queue and the ``llm`` rows; any other candidate
    tier (safety, infra-pending's empty tier, the default) terminates every tier.

    Loud-fail: PG errors logged via named exception + re-raised. PG unavailable →
    return 0 (supersede skipped — the new proposal still emits normally).

    Args:
        target_agent: target agent (core.autoagent_proposals.target_agent column).
        target_file: target agent .md absolute path.
        cycle_date: the run's own cycle date (YYYY-MM-DD), date-cast in the
            statement because the column is date-typed.
        pattern_label: the consolidated label the run's own push will own.
        candidate_tier: the new candidate's approval tier — the supersede's scope.

    Returns:
        count of other pending rows terminated.
    """
    if not HAS_PG_LOOP_WRITE:
        sys.stderr.write(
            "[daemon-cycle] supersede: PG unavailable (psycopg/helper import "
            f"failed) — skipped for agent={target_agent}\n"
        )
        return 0
    if not target_agent or not target_file:
        return 0
    if not cycle_date or not pattern_label:
        # Without the run's own identity the exclusion cannot be expressed, and
        # superseding without it terminalizes the very row this run will push.
        sys.stderr.write(
            "[daemon-cycle] supersede: missing run identity "
            f"(cycle_date={cycle_date!r} pattern_label={pattern_label!r}) — "
            f"skipped for agent={target_agent}\n"
        )
        return 0

    tier_clause = "AND approval_tier = 'auto' " if candidate_tier == "auto" else ""
    # The excluded triple IS the FU-1 dedup key — the identity the run's own push
    # will update, so it must survive its own supersede.
    update_sql = (
        "UPDATE core.autoagent_proposals "
        f"SET status = {_PG_PROPOSAL_STATUS_SQL}, "
        "rationale = CASE WHEN cycle_date = %s::date THEN %s ELSE %s END, "
        "reviewed_by = %s "
        "WHERE status = 'pending' "
        "AND target_agent = %s AND target_file = %s "
        f"{tier_clause}"
        "AND NOT (cycle_date = %s::date AND pattern_label = %s "
        "AND target_file = %s) "
        f"AND NOT {LIVE_TRIAL.IS_PROPOSAL_IN_TRIAL_SQL} "
        "RETURNING id"
    )
    update_params = (
        "unadjudicated",
        cycle_date,
        _SUPERSEDE_REASON_SAME_CYCLE,
        _SUPERSEDE_REASON_CROSS_DAY,
        _SUPERSEDE_ACTOR,
        target_agent,
        target_file,
        cycle_date,
        pattern_label,
        target_file,
        TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,
    )
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(update_sql, update_params)
                superseded_ids = [row[0] for row in cur.fetchall()]
            conn.commit()
    except Exception as exc:  # noqa: BLE001 — loud-fail: log named + re-raise
        sys.stderr.write(
            f"[daemon-cycle] supersede ERROR (PG) for agent={target_agent}: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        raise

    if superseded_ids:
        sys.stderr.write(
            f"[daemon-cycle] supersede: agent={target_agent} terminated "
            f"{len(superseded_ids)} other pending row(s) ids={superseded_ids} "
            f"→ unadjudicated (fresher per-agent proposal)\n"
        )
    return len(superseded_ids)


# Head of every stored generation-closed rationale, a writer no cycle runs any more →
# classify_failure_rationale still prefix-tests historical rows against it.
_GENERATION_CLOSED_REASON = "generation closed until live trials"


# Live-trial decision: a decided-without-win trial's pending bound row → terminal, as is a won
# one sized on an A/A start invalidated since
_TRIAL_DECISION = SimpleNamespace(
    # Head of every void rationale, a won row's on an invalidated A/A start included;
    # classify_failure_rationale prefix-tests against it → a stored 'rejected' row of either
    # (label-absent schema) never advances the reject streak.
    VOID_REASON="voided live trial, never judged",
    # Head of a harm / retire rationale — no classifier branch → advances the reject streak
    REASON="live trial decided without a win",
    # Actor token from the closed set declared at monitor/prisma/schema.prisma →
    # AutoagentProposal.reviewedBy — the live trial's decision, its verdict or void.
    ACTOR="daemon-cycle-trial-decision",
)


def update_decided_trial_proposals() -> list[int]:
    """Terminalize every pending bound row of a live trial decided without a win, or won on an
    A/A start invalidated since → ids moved.

    One idempotent statement, whatever cycle wrote the decision: a harm or retire key stores
    'rejected' (the trial judged the change), a void key — and a win whose pre-registration's
    aa_start_id holds an aa-invalidation row (that start sized nothing), its reason
    LIVE_TRIAL.AA_INVALIDATED_REASON — 'unadjudicated' through the shared status fragment
    ('rejected' on a schema without that label, its rationale head keeping it out of the reject
    streak), the generator's rationale kept after that head. reviewed_at is stamped → the push
    UPSERT's freeze keeps the row and its diff against a same-key push. Any other won trial's row
    and a row no longer pending are never touched.

    Runs apart from the decision writer: a fault here is a named WARN and an empty list, the
    landed decision stays reported as recorded, and the next writing cycle moves the row.
    PG unavailable → named stderr line, no connection.
    """
    if not HAS_PG_LOOP_WRITE:
        sys.stderr.write(
            "[daemon-cycle] trial decision step: PG unavailable (psycopg/helper import failed) "
            "— skipped\n"
        )
        return []
    try:
        moved = _pg_update_decided_trials()
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        sys.stderr.write(
            "[daemon-cycle] WARN: trial decision step — decided trials' pending bound rows not "
            f"terminalized: {_describe_fault(exc)}; the next writing cycle moves them\n"
        )
        return []
    _log_decided_trial_moves(moved)
    return [proposal_id for proposal_id, _status, _outcome, _reason in moved]


def _pg_update_decided_trials() -> list[tuple]:
    """(id, status, outcome, reason) of each row the one statement moved; raises on a PG fault."""
    update_params = (
        "unadjudicated",
        _TRIAL_DECISION.VOID_REASON,
        _TRIAL_DECISION.REASON,
        _TRIAL_DECISION.ACTOR,
        LIVE_TRIAL.AA_INVALIDATED_REASON,
        TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,
        TRIAL_LEDGER.EVENT.AA_INVALIDATION,
    )
    with _pg_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(_get_decided_trial_update_sql(), update_params)
            moved = cur.fetchall()
        conn.commit()
    return moved


def _get_decided_trial_update_sql() -> str:
    # built at call time → the status fragment is read only where the PG helper imported
    return (
        "UPDATE core.autoagent_proposals AS w "
        f"SET status = CASE WHEN d.outcome IN ('void', 'win') THEN {_PG_PROPOSAL_STATUS_SQL} "
        "ELSE 'rejected' END, "
        "rationale = CASE WHEN d.outcome IN ('void', 'win') THEN %s::text ELSE %s::text END "
        "|| ': ' || d.outcome || ' (' || COALESCE(d.reason, 'no reason') || ')' "
        "|| COALESCE(': ' || NULLIF(w.rationale, ''), ''), "
        "reviewed_at = now(), reviewed_by = %s "
        f"FROM ({_DECIDED_TRIAL_SQL}) AS d "
        "WHERE w.id = d.proposal_id AND w.status = 'pending' "
        "RETURNING w.id, w.status::text, d.outcome, d.reason"
    )


def _log_decided_trial_moves(moved: list[tuple]) -> None:
    for proposal_id, status, outcome, reason in moved:
        sys.stderr.write(
            f"[daemon-cycle] INFO: trial decision step — proposal id={proposal_id} → {status} "
            f"({outcome} {reason or 'no reason'}): reviewed, frozen against a same-key push\n"
        )


# -- Chronic Haiku-timeout back-off (generation side) -----------------------


class BackoffState(NamedTuple):
    """One target's back-off standing — a held hold is never a silent one."""

    streak: int  # consecutive timeouts recorded under the CURRENT ceiling
    held_cycles: int  # consecutive back-off skip cycles at the head
    superseded_skipped: int  # timeouts looked past as measured under another ceiling
    probe_due: bool


def get_recorded_timeout_ceiling(rationale: str) -> int | None:
    """Recover the ceiling a timeout row was measured against, or None."""
    match = _RECORDED_CEILING_RE.match((rationale or "").strip())
    return int(match.group(1)) if match else None


def build_backoff_state(
    rationales: "list[str]",
    *,
    ceiling_sec: int | None = None,
    probe_cycles: int | None = None,
) -> BackoffState:
    """Evaluate a target's back-off standing from its newest-first rationales.

    Three row classes, each answering a different question:

    * A timeout recorded under the CURRENT ceiling is evidence and advances the
      streak. One recorded under a SUPERSEDED ceiling is evidence about a regime
      that no longer exists — it is looked past, neither advancing nor breaking.
      An UNPARSEABLE ceiling counts as not-superseded, so an unreadable value
      keeps the back-off rather than releasing it.
    * A back-off skip row is not itself a timeout, so it is looked past for the
      streak — but counted separately, because that count IS "held for N cycles"
      and nothing else in the history carries it.
    * Any other row is a genuine adjudication and breaks the run, unchanged.

    Args:
        rationales: proposal rationales for one target, newest first.
        ceiling_sec: ceiling to evaluate against (default HAIKU_TIMEOUT_SEC).
        probe_cycles: hold bound (default TIMEOUT_BACKOFF_PROBE_CYCLES).

    Returns:
        BackoffState — streak, held cycles, superseded count, probe verdict.
    """
    ceiling = HAIKU_TIMEOUT_SEC if ceiling_sec is None else ceiling_sec
    bound = TIMEOUT_BACKOFF_PROBE_CYCLES if probe_cycles is None else probe_cycles
    streak = 0
    held_cycles = 0
    superseded_skipped = 0
    in_head_run = True
    for rationale in rationales:
        text = (rationale or "").strip()
        if text.startswith(TIMEOUT_BACKOFF_RATIONALE_PREFIX):
            if in_head_run:
                held_cycles += 1
            continue
        in_head_run = False
        if not text.startswith(HAIKU_TIMEOUT_RATIONALE_PREFIX):
            break
        recorded = get_recorded_timeout_ceiling(text)
        if recorded is not None and recorded != ceiling:
            superseded_skipped += 1
            continue
        streak += 1
    return BackoffState(
        streak=streak,
        held_cycles=held_cycles,
        superseded_skipped=superseded_skipped,
        probe_due=held_cycles >= bound,
    )


def read_backoff_state(target_file: str) -> BackoffState:
    """Read one target's proposal history and evaluate its back-off standing.

    Keyed on ``target_file`` ALONE — one consolidated proposal is emitted per agent
    per cycle, so "consecutive" is a per-TARGET aggregate across that agent's
    patterns, not strictly per-pattern. Slightly more eager back-off, but any single
    'ok' still resets it → no suppression risk.

    PG unavailable (HAS_PG_LOOP_WRITE False) or any read error → an all-zero state
    (fail-OPEN: a read failure must never silently snooze a healthy candidate).
    Empty target_file → the same.

    Args:
        target_file: target agent .md absolute path (core.autoagent_proposals.target_file).

    Returns:
        BackoffState — all-zero, probe_due False, when nothing could be read.
    """
    empty = BackoffState(
        streak=0, held_cycles=0, superseded_skipped=0, probe_due=False
    )
    if not HAS_PG_LOOP_WRITE or not target_file:
        return empty

    # Bounded window — only the recent history matters for a back-off decision;
    # LIMIT keeps the scan cheap and avoids walking years of rows.
    select_sql = (
        "SELECT rationale FROM core.autoagent_proposals "
        "WHERE target_file = %s "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT 50"
    )
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (target_file,))
                rows = cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not snooze
        sys.stderr.write(
            f"[daemon-cycle] timeout-backoff: PG read failed for "
            f"target={target_file} — fail-open (count=0): "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return empty

    return build_backoff_state([(row[0] or "") for row in rows])


def consecutive_timeout_count(target_file: str) -> int:
    """Length of the leading consecutive-timeout run for a target.

    The gate's own seam, kept as the run_cycle entry point. A single non-timeout
    row resets it to 0 (the candidate re-arms automatically; this is the recovery
    path for a transiently-flaky-but-generatable target) — but that row can only
    be produced by the Haiku call a closed gate suppresses, which is why
    ``BackoffState.probe_due`` exists beside this count.

    Args:
        target_file: target agent .md absolute path.

    Returns:
        int — 0 when none, on read error, or when PG is unavailable.
    """
    return read_backoff_state(target_file).streak


def backoff_skip_proposal(target_file: str, streak: int) -> PatchProposal:
    """Build the observable 'skipped' PatchProposal for a backed-off target.

    No Haiku call was made — this is the loud, persisted record of the back-off
    decision (per shared-self-improve-hygiene Precondition Loud-Fail: the skip is
    surfaced in the proposal row, never silent). Empty diff + a back-off rationale
    + parse_mode='skipped'. run_cycle maps this to a terminal 'unadjudicated' row whose
    `error` field stays EMPTY, so the cycle does not flip to 'partial'.

    Args:
        target_file: target agent .md absolute path.
        streak: the consecutive-timeout count that tripped the threshold.

    Returns:
        PatchProposal — empty-diff skip record.
    """
    return PatchProposal(
        target_file=target_file,
        rationale=TIMEOUT_BACKOFF_RATIONALE_TEMPLATE.format(
            n=streak, thr=TIMEOUT_BACKOFF_THRESHOLD
        ),
        proposed_diff="",
        touched_frontmatter=False,
        estimated_added_lines=0,
        raw_response="",
        parse_mode="skipped",
    )


# -- Generation-side pattern lifecycle gates (anti-fossil) -------------------


def _terminalize_pattern(
    agent: str,
    pattern: Pattern,
    event_ts: str,
    *,
    reason: str,
    log_label: str,
    eval_result: str,
) -> None:
    """Shared terminal action for every pattern-drop gate — deliberately unenumerated
    so adding a gate needs no docstring edit (grep the callers for the current set).

    Transitions a fossil pattern's core.learning_log row to terminal 'rejected'
    (the intake predicate stops selecting it next cycle on), then loudly records
    the drop (fail-on-None stderr WARN + loop-event emit). The gates differ
    only in WHICH patterns reach here (their own predicate) plus the reason /
    log_label / eval_result strings — this tail MUST stay in lockstep, so it lives
    once. A failed transition (PG write error) still drops for this cycle.
    """
    transitioned = _pg_reject_learning_pattern(pattern.row_id, reason)
    if transitioned is None:
        sys.stderr.write(
            f"[daemon-cycle] {log_label}: learning_log id={pattern.row_id} "
            "transition matched no row (already terminal or PG write failed) "
            "— pattern still skipped this cycle\n"
        )
    _warn_pattern_skip(
        agent,
        pattern.raw_line,
        event_ts,
        eval_result=eval_result,
        reason=reason,
    )


def drop_reject_streak_patterns(
    agent: str,
    patterns: list[Pattern],
    rows: list[tuple[str, str, str]] | None = None,
) -> list[Pattern]:
    """Reject-streak gate — snooze patterns whose proposals keep getting rejected.

    A pattern whose last REJECT_STREAK_THRESHOLD adjudicated proposals were ALL
    genuine rejects is a fossil: the generator re-proposes every cycle from a
    signal the review side keeps refusing. Transition its core.learning_log row
    to terminal 'rejected' (the intake predicate stops selecting it from the
    next cycle on) and drop it from THIS cycle's generation. The drop is loud
    (stderr WARN + eval_result='reject-streak-snooze' loop event), never silent.

    Fail-open: proposal-history read failure / synthetic row_id → pattern kept.
    A failed transition (PG write error) still drops for this cycle — the
    streak evidence stands — and retries naturally on the next cycle.

    Args:
        agent: pattern target agent (group key).
        patterns: the agent's intake patterns (freq DESC).
        rows: pre-fetched _fetch_proposal_history result — _drop_gated_patterns
            shares one fetch across every proposal-history gate (read-only
            here). None → self-fetch (backward-compatible for direct callers).

    Returns:
        surviving patterns, input order preserved.
    """
    if rows is None:
        rows = _fetch_proposal_history(agent)
    if rows is None:
        return patterns

    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        if pattern.row_id <= 0:
            kept.append(pattern)
            continue
        streak = consecutive_reject_count(pattern.label, rows)
        if streak < REJECT_STREAK_THRESHOLD:
            kept.append(pattern)
            continue
        reason = REJECT_STREAK_REASON_TEMPLATE.format(
            n=streak, thr=REJECT_STREAK_THRESHOLD
        )
        _terminalize_pattern(
            agent,
            pattern,
            event_ts,
            reason=reason,
            log_label="reject-streak",
            eval_result="reject-streak-snooze",
        )
    return kept


def drop_reverted_patterns(
    agent: str,
    patterns: list[Pattern],
    rows: list[tuple[str, str, str]] | None = None,
) -> list[Pattern]:
    """Reverted-proposal gate — snooze patterns whose applied change was reverted.

    A 'reverted' proposal row records a human/CLI back-out of an APPLIED
    change — the strongest terminal verdict a pattern can receive.
    Regenerating from the same pattern would re-propose the exact change a
    human just backed out, so the covering pattern's core.learning_log row is
    transitioned to terminal 'rejected' (the intake predicate stops selecting
    it) and dropped from THIS cycle's generation. Loud (stderr WARN +
    eval_result='reverted-snooze' loop event), never silent. The proposal row
    itself is NOT mutated — 'reverted' stays 'reverted', and the apply-side
    backlog SELECT already excludes it via its pending/snoozed predicates.

    Fail-open: proposal-history read failure / synthetic row_id → pattern kept.
    ``rows`` mirrors drop_reject_streak_patterns — a pre-fetched
    _fetch_proposal_history result (None → self-fetch).
    """
    if rows is None:
        rows = _fetch_proposal_history(agent)
    if rows is None:
        return patterns

    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        if pattern.row_id <= 0:
            kept.append(pattern)
            continue
        covered = any(
            status == "reverted"
            and _covers_pattern_label(pattern.label, proposal_label)
            for status, proposal_label, _rationale in rows
        )
        if not covered:
            kept.append(pattern)
            continue
        _terminalize_pattern(
            agent,
            pattern,
            event_ts,
            reason=REVERTED_SNOOZE_REASON,
            log_label="reverted-snooze",
            eval_result="reverted-snooze",
        )
    return kept


def drop_apply_capped_patterns(
    agent: str,
    patterns: list[Pattern],
    rows: list[tuple[str, str, str]] | None = None,
) -> list[Pattern]:
    """Repeat-apply cap — stop proposing once N patches failed to fix the problem.

    A pattern that has already landed APPLY_CAP_THRESHOLD patches and is STILL
    being selected has had its remedy disproven N times: each apply stacked
    another prose rule onto the live agent body without retiring the previous
    one, which is how one agent accumulated four mutually-unreachable budget
    thresholds. Cap it — transition the covering core.learning_log row to
    terminal 'rejected' (the intake predicate stops selecting it from the next
    cycle on) and drop it from THIS cycle. Loud (stderr WARN +
    eval_result='repeat-apply-cap' loop event), never silent.

    NAMING BOUNDARY — do not collapse this into a resolution. Terminal
    'rejected' means STOP PROPOSING and nothing more. The targeted signal is
    still live; the cap only stops the loop from stacking an (N+1)th
    contradictory rule on top of it, and the capped row is an OPEN item needing
    a human design decision. It MUST NOT be renamed, aliased or documented as
    resolved / fixed / closed, MUST NOT write the 'applied' terminal status, and
    MUST NOT route through discharge_learning_pattern — that path claims the
    underlying problem is discharged, which the still-accumulating live signal
    refutes. Pinned by TestApplyCapNamingBoundary.

    Evidence caveat: selection implies a passing pair — drop_pair_failing_patterns
    keeps a keyed row only on a passing S2f pair this cycle and skips it when the
    floor is unreadable. So a high apply count is strong evidence of
    non-abatement, NOT proof of it.

    False-positive cost — NOT one manual status reset, and the threshold is not
    sized on a claim that it is. A parked row has no re-arm at all: setting its
    core.learning_log status back to 'identified' is inert AND lossy, because the
    cap is recomputed every cycle from this agent's applied-proposal history in
    core.autoagent_proposals and reads nothing off the learning_log row — so the
    row re-parks on the next run and overwrites its original park timestamp and
    reason (the identical claim APPLY_CAP_REASON_TEMPLATE and the monitor's
    APPLY_CAP_REARM_HINT make; this docstring previously contradicted both).
    Clearing a false positive means clearing or SCOPING that apply evidence, and
    no code path here offers it. What sizes APPLY_CAP_THRESHOLD is the pair of
    arguments at its definition — the sibling-threshold mirror and the
    _fetch_proposal_history LIMIT 50 window bound — never a cheap recovery.

    Fail-open: proposal-history read failure / synthetic row_id → pattern kept.
    A failed transition (PG write error) still drops for this cycle — the apply
    evidence stands — and retries naturally on the next cycle.

    Args:
        agent: pattern target agent (group key).
        patterns: the agent's intake patterns (freq DESC).
        rows: pre-fetched _fetch_proposal_history result — _drop_gated_patterns
            shares one fetch across every proposal-history gate (read-only
            here). None → self-fetch (backward-compatible for direct callers).

    Returns:
        surviving patterns, input order preserved.
    """
    if rows is None:
        rows = _fetch_proposal_history(agent)
    if rows is None:
        return patterns

    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        if pattern.row_id <= 0:
            kept.append(pattern)
            continue
        applies = covering_apply_count(pattern.label, rows)
        if applies < APPLY_CAP_THRESHOLD:
            kept.append(pattern)
            continue
        reason = APPLY_CAP_REASON_TEMPLATE.format(n=applies, thr=APPLY_CAP_THRESHOLD)
        _terminalize_pattern(
            agent,
            pattern,
            event_ts,
            reason=reason,
            log_label="repeat-apply-cap",
            eval_result="repeat-apply-cap",
        )
    return kept


def _pattern_has_out_of_region_modify(
    pattern_label: str,
    rows: list[tuple[str, str, str]],
) -> bool:
    """Whether any pending proposal COVERING the pattern is an out-of-region MODIFY.

    Walks the agent's recent pending proposals (newest-first) and returns True on
    the first one whose proposal label covers ``pattern_label`` AND whose stored diff
    REMOVES a line outside every editable region (``_diff_modifies_out_of_region``).
    A covering pure-add proposal is re-anchorable, not structural → keep scanning.
    Empty diff / target_file → skipped (no evidence).
    """
    for proposal_label, proposed_diff, target_file in rows:
        if not _covers_pattern_label(pattern_label, proposal_label):
            continue
        if not proposed_diff.strip() or not target_file.strip():
            continue
        if _diff_modifies_out_of_region(proposed_diff, Path(target_file)):
            return True
    return False


def drop_non_auto_fixable_patterns(
    agent: str,
    patterns: list[Pattern],
) -> list[Pattern]:
    """Non-auto-fixable gate — terminalize out-of-region MODIFY patterns (RC3).

    A MODIFY proposal (it REMOVES a line) whose removed line sits OUTSIDE every
    editable region can never be expressed by the add-only synthesis pipeline, so
    the apply-side landing-zone guard rejects it EVERY cycle and the generator
    re-selects the pattern forever (the dev-shell ``--external-sources`` fossil).
    Detect such a pattern from its latest pending proposal diff and transition the
    ``core.learning_log`` row to terminal 'rejected' (the intake predicate stops
    selecting it from the next cycle on), then drop it from THIS cycle. The drop is
    loud (stderr WARN + ``eval_result='non-auto-fixable-skip'`` loop event).

    Shares the terminal action (``_terminalize_pattern``) with
    ``drop_reject_streak_patterns`` — the sibling that also TERMINALIZES (vs.
    ``drop_pair_failing_patterns``, which only skips for a cycle).

    Fail-open: proposal-diff read failure / synthetic row_id / no covering
    out-of-region MODIFY → pattern kept. A failed transition (PG write error) still
    drops for this cycle — the structural evidence stands — and retries naturally
    on the next cycle.

    Args:
        agent: pattern target agent (group key).
        patterns: the agent's intake patterns (freq DESC).

    Returns:
        surviving patterns, input order preserved.
    """
    rows = _fetch_pending_modify_diffs(agent)
    if rows is None:
        return patterns

    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        if pattern.row_id <= 0:
            kept.append(pattern)
            continue
        if not _pattern_has_out_of_region_modify(pattern.label, rows):
            kept.append(pattern)
            continue
        _terminalize_pattern(
            agent,
            pattern,
            event_ts,
            reason=NON_AUTO_FIXABLE_REASON,
            log_label="non-auto-fixable",
            eval_result="non-auto-fixable-skip",
        )
    return kept


def _get_utc_now() -> datetime:
    return datetime.now(timezone.utc)


def drop_pair_failing_patterns(agent: str, patterns: list[Pattern]) -> list[Pattern]:
    """Intake re-check: keep a keyed pattern only while its S2f pair passes (N49).

    Reads the pair the aggregator's status sweep reads — the UTC-day windows of
    get_pair_windows and the floors of read_pattern_floors — and, like it, evaluates pending
    at the windows' end, the day anchor: on one UTC day both actors read identical windows
    at one instant, so a no-SubagentStop spawn started within PENDING_GRACE before the anchor
    is pending for both all day. Intake rows are 'identified', and the aggregator's
    last_transition_at anchor gates only a 'dormant' row's re-entry, so no anchor
    applies here either. A failing or unreadable pair skips the pattern this cycle
    with a named reason (fail closed — an outage is never a pass); no status write,
    the aggregator owns the move to 'dormant'.
    """
    if not patterns:
        return patterns
    windows = get_pair_windows(_get_utc_now())
    evaluated_at = windows.end
    floors = (
        _pg_read_pattern_floors([agent], windows, evaluated_at) if HAS_PG_PATTERN_READ else None
    )
    event_ts = evaluated_at.strftime("%Y-%m-%dT00:00:00.000Z")
    kept: list[Pattern] = []
    for pattern in patterns:
        floor = None if floors is None else floors.get((agent, pattern.metric_key))
        if floor is not None and floor.verdict == VERDICT_PASS:
            kept.append(pattern)
            continue
        reason = _get_pair_skip_reason(pattern.metric_key, floor, windows.start.detection)
        _warn_pattern_skip(
            agent, pattern.raw_line, event_ts, eval_result=PAIR_FAIL_EVAL, reason=reason
        )
    return kept


def _get_pair_skip_reason(
    metric_key: str | None, floor: FloorResult | None, detection_start: datetime
) -> str:
    pair = f"{metric_key} pair from {detection_start:%Y-%m-%d}"
    if floor is None:
        return f"{pair}: floor unreadable — no verdict, skipped (fail closed); status unchanged"
    confirmation, baseline = floor.confirmation, floor.baseline
    return (
        f"{pair}: {floor.verdict} — confirmation {confirmation.events}/{confirmation.spawns} "
        f"vs floor-half baseline {baseline.events}/{baseline.spawns}, event sessions "
        f"{floor.detection.sessions}/{confirmation.sessions}; status unchanged"
    )


POWER = SimpleNamespace(
    VERDICT=SimpleNamespace(
        PASSING="passing",
        UNDERPOWERED="underpowered",
        INSUFFICIENT_HISTORY="insufficient-history",
        DESIGN_UNMEASURED="design-unmeasured",  # no design-effect row from a passed A/A — never passing
        UNCHECKED="unchecked",  # history, ledger or stored design effect unusable — never passing
    ),
    # eval_result = prefix + verdict; the longest fills the varchar(32) column exactly
    CHECK_EVAL_PREFIX="power-check-",
    # latest design-effect row per agent and row key among A/As whose aa-result passed, with
    # its start id; the start id in the dedupe keys joins them → one join for whole-roster and
    # subset A/As alike. An invalidated start drops out in the join, before DISTINCT ON picks →
    # an older valid pass stays readable under it
    DESIGN_EFFECT_SQL=(
        "SELECT DISTINCT ON (effect.agent, effect.payload->>'metric_key') "
        "effect.agent, effect.payload, split_part(effect.dedupe_key, ':', 2)::bigint "
        "FROM core.autoagent_trial_ledger AS effect "
        "JOIN core.autoagent_trial_ledger AS aa_result "
        "ON aa_result.dedupe_key = %s::text || split_part(effect.dedupe_key, ':', 2) "
        "AND aa_result.payload->>'overall' = %s "
        "AND NOT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger AS invalidation "
        "WHERE invalidation.event = %s "
        "AND invalidation.dedupe_key = %s::text || split_part(effect.dedupe_key, ':', 2)) "
        "WHERE effect.event = %s AND effect.agent = ANY(%s) "
        "ORDER BY effect.agent, effect.payload->>'metric_key', "
        "effect.recorded_at DESC, effect.id DESC"
    ),
    LABEL=SimpleNamespace(
        # method B = the floor-half baseline over session-mapped spawns; reported, never decides
        METHOD_B="method B (session-mapped, information only)",
        # the floor-half baseline runs above the projection window's rate → a smaller bound
        EMIT_FAILURE="emit_failure baseline pass-leaning, information only",
    ),
)


class PowerUnits(NamedTuple):
    projected: float
    # None = no finite trial size, or the design effect is unmeasured
    required: float | None


class PowerCheck(NamedTuple):
    verdict: str
    units: PowerUnits
    design_effect: float | None  # design effect the units were sized at; None = unmeasured


class GuardrailDesignEffects(NamedTuple):
    """The agent's guardrail rows from passed A/As; None = no row."""

    no_stop: float | None  # the leg's own row: sizes its harm check
    proxy: float | None  # the union-event emit_failure row: stated only, sizes and stops nothing


class PowerPass(NamedTuple):
    """One power-passing pattern with the evidence a bound candidate's live trial is sized on."""

    pattern: Pattern
    baseline: WindowCount
    design_effect: float
    required: float  # both arms' units at design_effect
    spawns: list[SpawnFacts]
    provenance_start: datetime | None  # the floor's; None covers nothing
    aa_start_id: int | None  # the A/A start design_effect came from
    guardrail_design_effects: GuardrailDesignEffects = GuardrailDesignEffects(None, None)


class PowerResult(NamedTuple):
    counts: dict[str, int]  # verdict → count, every verdict present
    passes: list[PowerPass]
    windows: PairWindows | None  # None = no keyed pattern, nothing judged


class PowerInputs(NamedTuple):
    provenance_start: datetime | None
    spawns: dict[str, list[SpawnFacts]]
    # (agent, metric key) → its latest passed A/A design effect; an absent pair is unmeasured
    design_effects: dict[tuple[str, str], float]
    # design effect unusable: every pair on a ledger fault, one pair on an invalid stored row
    unchecked_keys: frozenset[tuple[str, str]]
    # (agent, metric key) → the A/A start its design effect came from
    aa_start_ids: dict[tuple[str, str], int]
    # agent → its union-event row's design effect; never read by the power check
    proxy_design_effects: Mapping[str, float] = MappingProxyType({})


class PowerSubject(NamedTuple):
    key: tuple[str, str]  # (agent, metric key) in the power inputs
    floor: FloorResult


class CheckedSubject(NamedTuple):
    subject: PowerSubject
    check: PowerCheck


def check_pattern_power(patterns: list[Pattern], *, skip_loop_emit: bool) -> PowerResult:
    """Intake power check: each floor-passing keyed pattern → one counted verdict.

    The floor is get_floor_verdict over the spawn read the power inputs come from, so
    both judge one history. Each verdict is a stderr line plus a census loop event
    (none under skip_loop_emit); verdict only — no status write, no pattern parked or dropped.
    A floor-failing keyed pattern gets no verdict and is not counted: it gets N49's named
    stale-pattern-skip instead, the aggregator owning its move to 'dormant'.
    Each fault WARNs and never passes: an unreadable history or missing trial math counts
    every keyed pattern unchecked; an unreadable ledger counts every floor-passing one
    unchecked, an invalid stored design effect only the patterns on that agent's metric key.

    Returns:
        verdict counts (every verdict present), the passing patterns' evidence and the
        windows they were judged on.
    """
    counts = _get_power_counts()
    passes: list[PowerPass] = []
    keyed = [pattern for pattern in patterns if pattern.metric_key is not None]
    if not keyed:
        return PowerResult(counts, passes, None)
    windows = get_pair_windows(_get_utc_now())
    event_ts = windows.end.strftime("%Y-%m-%dT00:00:00.000Z")
    inputs = _read_power_inputs(sorted({pattern.agent for pattern in keyed}), windows)
    for pattern in keyed:
        verdict, detail, power_pass = _get_pattern_power_verdict(pattern, inputs, windows)
        if verdict is None:
            _warn_floor_fail_skip(pattern, detail, event_ts, skip_loop_emit=skip_loop_emit)
            continue
        counts[verdict] += 1
        if power_pass is not None:
            passes.append(power_pass)
        _send_power_verdict(pattern, verdict, detail, event_ts, skip_loop_emit=skip_loop_emit)
    return PowerResult(counts, passes, windows)


def _warn_floor_fail_skip(
    pattern: Pattern, reason: str, event_ts: str, *, skip_loop_emit: bool
) -> None:
    """A floor-failing keyed pattern's named stale-pattern-skip, carrying PAIR_FAIL_EVAL."""
    _warn_pattern_skip(
        pattern.agent,
        pattern.raw_line,
        event_ts,
        eval_result=PAIR_FAIL_EVAL,
        reason=reason,
        skip_loop_emit=skip_loop_emit,
    )


def _get_pattern_power_verdict(
    pattern: Pattern, inputs: PowerInputs | None, windows: PairWindows
) -> tuple[str | None, str, PowerPass | None]:
    """(verdict, detail, evidence when passing) of one keyed pattern.

    A floor that does not pass → no verdict (None) and the pair skip reason as detail.
    """
    if inputs is None:
        return POWER.VERDICT.UNCHECKED, "power inputs unavailable", None
    spawns = inputs.spawns.get(pattern.agent, [])
    # judged at the day anchor, the instant the intake re-check judged the floor at
    floor = get_floor_verdict(
        spawns, pattern.metric_key, windows, inputs.provenance_start, windows.end
    )
    if floor.verdict != VERDICT_PASS:
        reason = _get_pair_skip_reason(pattern.metric_key, floor, windows.start.detection)
        return None, reason, None
    subject = PowerSubject((pattern.agent, pattern.metric_key), floor)
    if subject.key in inputs.unchecked_keys:
        return POWER.VERDICT.UNCHECKED, "A/A design effect unusable", None
    check = get_power_check(subject, inputs, windows)
    power_pass = _get_power_pass(pattern, CheckedSubject(subject, check), inputs)
    method_b = _get_method_b_baseline(subject, inputs, windows)
    detail = _get_pattern_power_detail(subject, check, method_b)
    return check.verdict, detail, power_pass


def _get_power_pass(
    pattern: Pattern, checked: CheckedSubject, inputs: PowerInputs
) -> PowerPass | None:
    """The pattern's live-trial evidence when its check passed with a finite size; else None."""
    subject, check = checked
    design_effect, required = check.design_effect, check.units.required
    if check.verdict != POWER.VERDICT.PASSING or design_effect is None or required is None:
        return None
    return PowerPass(
        pattern,
        subject.floor.baseline,
        design_effect,
        required,
        inputs.spawns.get(pattern.agent, []),
        inputs.provenance_start,
        inputs.aa_start_ids.get(subject.key),
        GuardrailDesignEffects(
            inputs.design_effects.get((pattern.agent, METRIC_NO_SUBAGENT_STOP)),
            inputs.proxy_design_effects.get(pattern.agent),
        ),
    )


def get_power_check(subject: PowerSubject, inputs: PowerInputs, windows: PairWindows) -> PowerCheck:
    """Power check of one floor-passing pattern, read from inputs at the subject's key.

    Projected units = the agent's spawns per day over the 28 days before D × the 84-day
    horizon; NULL-agent_id spawns count nowhere. Bound = 2 × the trial_design per-arm
    maximum — the larger of the efficacy and harm samples, grown at the agent's own k — at
    the floor-half baseline rate × the key's design effect from a passed A/A.
    In order: fewer than 28 provenance-covered days → insufficient-history; no design
    effect at the key → design-unmeasured; a rate with no finite size → underpowered.
    """
    history_start = windows.end - BASELINE.MIN_COVERED
    units = sum(
        1
        for spawn in inputs.spawns.get(subject.key[0], [])
        if spawn.agent_id is not None and history_start <= spawn.started_at < windows.end
    )
    design_effect = inputs.design_effects.get(subject.key)
    projected = trial_design.get_projected_units(units / BASELINE.MIN_COVERED.days)
    required = _get_required_units(
        subject.floor.baseline, design_effect, get_guardrail_count(subject.key[0])
    )
    if inputs.provenance_start is None or inputs.provenance_start > history_start:
        verdict = POWER.VERDICT.INSUFFICIENT_HISTORY
    elif design_effect is None:
        verdict = POWER.VERDICT.DESIGN_UNMEASURED
    elif required is not None and _is_bound_reached(units, required):
        verdict = POWER.VERDICT.PASSING
    else:
        verdict = POWER.VERDICT.UNDERPOWERED
    return PowerCheck(verdict, PowerUnits(projected, required), design_effect)


def _get_required_units(
    baseline: WindowCount, design_effect: float | None, guardrail_count: int
) -> float | None:
    """Both arms' units of the bound; None when the rate has no finite size or no design effect."""
    maximum = _get_maximum_sample_size(baseline.events, baseline.spawns, guardrail_count)
    if maximum is None or design_effect is None:
        return None
    return trial_design.get_required_units(maximum, design_effect=design_effect)


def _is_bound_reached(units: int, required: float) -> bool:
    """units × horizon / window ≥ required, cross-multiplied → exact at the inclusive bound.

    The float projection (units / 28) × 84 can round below an equal bound (122 → 365.99…).
    """
    return units * trial_design.HORIZON_DAYS >= Fraction(required) * BASELINE.MIN_COVERED.days


def _get_power_counts() -> dict[str, int]:
    return dict.fromkeys(vars(POWER.VERDICT).values(), 0)


def _read_power_inputs(agents: list[str], windows: PairWindows) -> PowerInputs | None:
    """Spawn history + latest passed A/A design effects; None (WARN) when the history is unusable.

    A ledger fault keeps the history, so the floor is still judged before anything counts.
    """
    history = _read_power_history(agents, windows)
    if history is None:
        return None
    return PowerInputs(*history, *_read_power_design_effects(agents))


def _read_power_history(
    agents: list[str], windows: PairWindows
) -> tuple[datetime | None, dict[str, list[SpawnFacts]]] | None:
    """Provenance start + each agent's spawns over the pair windows; None (WARN) when unusable."""
    if _TRIAL_DESIGN_IMPORT_EXC is not None:
        cause = f"trial_design import failed: {_describe_fault(_TRIAL_DESIGN_IMPORT_EXC)}"
    elif not HAS_PG_PATTERN_READ:
        cause = "PG pattern reads unavailable (helper import failed)"
    else:
        try:
            return _pg_read_spawn_facts(agents, windows)
        except Exception as exc:  # noqa: BLE001 — any read failure is an outage → fail closed
            cause = f"spawn history unreadable: {_describe_fault(exc)}"
    _warn_power_unchecked(cause, "every keyed intake pattern")
    return None


def _read_power_design_effects(
    agents: list[str],
) -> tuple[
    dict[tuple[str, str], float],
    frozenset[tuple[str, str]],
    dict[tuple[str, str], int],
    dict[str, float],
]:
    """((agent, metric key) → design effect of its latest passed A/A's row, unchecked pairs,
    pair → that row's start id, agent → its union-event row's proxy design effect).

    WARN per fault. A pair with no row from a passed, uninvalidated A/A is absent
    (design-unmeasured). A read fault — the table absent on a migrate-failed schema included —
    fails every pair closed.
    """
    if not HAS_PG_LOOP_WRITE:
        cause = "trial ledger unreadable: PG helper import failed"
    else:
        try:
            with _pg_connect() as conn, conn.cursor() as cur:
                event = TRIAL_LEDGER.EVENT
                cur.execute(
                    POWER.DESIGN_EFFECT_SQL,
                    (
                        f"{event.AA_RESULT}:",
                        AA.VERDICT.PASS,
                        event.AA_INVALIDATION,
                        f"{event.AA_INVALIDATION}:",
                        event.AA_ARM_DESIGN_EFFECT,
                        agents,
                    ),
                )
                rows = cur.fetchall()
        except Exception as exc:  # noqa: BLE001 — any read fault is an outage → fail closed
            cause = f"A/A design effect unreadable: {_describe_fault(exc)}"
        else:
            return (*_get_design_effects(rows), _get_proxy_design_effects(rows))
    _warn_power_unchecked(cause, "every floor-passing keyed intake pattern")
    return {}, frozenset((agent, key) for agent in agents for key in METRIC_KEYS), {}, {}


def _get_design_effects(
    rows: list[tuple[str, dict, int]],
) -> tuple[
    dict[tuple[str, str], float], frozenset[tuple[str, str]], dict[tuple[str, str], int]
]:
    """((agent, metric key) → design effect read, pairs whose stored row is not a design effect,
    pair → the start id of the row read).

    A row keyed outside DESIGN_EFFECT_ROW_KEYS — the pre-split union-event `emit_failure` row
    included — was measured under no current definition and sizes nothing.
    """
    metric_keys = {row_key: key for key, row_key in DESIGN_EFFECT_ROW_KEYS.items()}
    design_effects: dict[tuple[str, str], float] = {}
    invalid_keys: set[tuple[str, str]] = set()
    aa_start_ids: dict[tuple[str, str], int] = {}
    for agent, payload, aa_start_id in rows:
        row_key = payload.get("metric_key") if isinstance(payload, dict) else None
        if isinstance(payload, dict) and row_key not in metric_keys:
            continue
        metric_key = metric_keys.get(row_key)
        try:
            design_effects[(agent, metric_key)] = _get_stored_design_effect(payload)
            aa_start_ids[(agent, metric_key)] = aa_start_id
        except (ArithmeticError, AttributeError, TypeError, ValueError) as exc:
            invalid_keys.add((agent, metric_key))
            _warn_power_unchecked(
                f"agent={agent} key={metric_key}: stored A/A design effect invalid: "
                f"{_describe_fault(exc)}",
                "every floor-passing intake pattern of the agent on that key",
            )
    return design_effects, frozenset(invalid_keys), aa_start_ids


def _get_proxy_design_effects(rows: list[tuple[str, dict, int]]) -> dict[str, float]:
    """agent → design effect of its pre-split union-event `emit_failure` row; an unreadable row → WARN, none."""
    proxies: dict[str, float] = {}
    for agent, payload, _ in rows:
        if not isinstance(payload, dict) or payload.get("metric_key") != METRIC_EMIT_FAILURE:
            continue
        try:
            proxies[agent] = _get_stored_design_effect(payload)
        except (ArithmeticError, AttributeError, TypeError, ValueError) as exc:
            sys.stderr.write(
                f"[daemon-cycle] WARN: agent={agent}: union-event A/A row unreadable: "
                f"{_describe_fault(exc)}; no proxy line on its pre-registration\n"
            )
    return proxies


def _get_stored_design_effect(payload: dict) -> float:
    """One A/A row's value, a value below 1 read as 1; raises unless the declared keys carry a finite value.

    A near-1 estimate below 1 by noise then sizes as independent spawns, never as more power.
    """
    keys = TRIAL_LEDGER.PAYLOAD_KEYS[TRIAL_LEDGER.EVENT.AA_ARM_DESIGN_EFFECT]
    if set(payload) != set(keys):
        raise ValueError(f"stored keys {sorted(payload)} are not {', '.join(keys)}")
    value = float(payload["value"])
    if not math.isfinite(value):
        raise ValueError(f"stored design effect {value} is not finite")
    return max(value, 1.0)


def _warn_power_unchecked(cause: str, scope: str) -> None:
    sys.stderr.write(
        f"[daemon-cycle] WARN: power check — {cause}; {scope} counts unchecked, none passing\n"
    )


def _get_maximum_sample_size(events: int, spawns: int, guardrail_count: int) -> int | None:
    """Per-arm trial maximum at rate events/spawns, grown to power at k guardrails; None if unsized."""
    if not 0 < events < spawns:
        return None
    rate = events / spawns
    maximum = trial_design.get_trial_sample_size(rate)
    if maximum is None:
        return None
    return trial_design.get_grown_sample_size(rate, maximum, guardrail_count=guardrail_count)


def _get_method_b_baseline(
    subject: PowerSubject, inputs: PowerInputs, windows: PairWindows
) -> WindowCount:
    """Method-B baseline, information only: floor read over the agent's session-mapped spawns."""
    agent, metric_key = subject.key
    mapped = [spawn for spawn in inputs.spawns.get(agent, []) if spawn.session_id is not None]
    return get_floor_verdict(
        mapped, metric_key, windows, inputs.provenance_start, windows.end
    ).baseline


def _get_pattern_power_detail(
    subject: PowerSubject, check: PowerCheck, method_b: WindowCount
) -> str:
    """Information-only detail of one checked pattern: power figures, method-B baseline, label."""
    detail = _get_power_detail(subject.floor, check, method_b)
    if subject.key[1] == METRIC_EMIT_FAILURE:
        return f"{detail} ({POWER.LABEL.EMIT_FAILURE})"
    return detail


def _get_power_detail(floor: FloorResult, check: PowerCheck, method_b: WindowCount) -> str:
    baseline = floor.baseline
    units = check.units
    design_effect = check.design_effect
    if design_effect is None:
        required_label = "unknown (design effect unmeasured: no design-effect row from a passed A/A)"
    elif units.required is None:
        required_label = f"no finite size (design effect {design_effect:g})"
    else:
        required_label = f"{units.required:.0f} (design effect {design_effect:g})"
    return (
        f"floor-half baseline {baseline.events}/{baseline.spawns}, projected "
        f"{units.projected:.0f} units in {trial_design.HORIZON_DAYS} d vs required "
        f"{required_label}; {POWER.LABEL.METHOD_B} {method_b.events}/{method_b.spawns}"
    )


def _send_power_verdict(
    pattern: Pattern, verdict: str, detail: str, event_ts: str, *, skip_loop_emit: bool
) -> None:
    sys.stderr.write(
        f"[daemon-cycle] INFO: power check — agent={pattern.agent} key={pattern.metric_key}: "
        f"{verdict} — {detail}; status unchanged\n"
    )
    if not skip_loop_emit:
        _emit_gate_loop_event(pattern.agent, event_ts, POWER.CHECK_EVAL_PREFIX + verdict)


SHADOW = SimpleNamespace(
    # W = 0 on every install → each spawn is its own task unit
    TASK_WINDOW=timedelta(0),
)


# open live trial = a live pre-registration with no <live trial key>:decision row; one statement
_OPEN_LIVE_TRIAL_FROM = (
    "FROM core.autoagent_trial_ledger p WHERE p.event = %s AND NOT EXISTS ("
    "SELECT 1 FROM core.autoagent_trial_ledger d WHERE d.dedupe_key = p.trial_key || ':decision')"
)
# pre-registration p sized on an A/A start holding an aa-invalidation row (its rows size
# nothing); binds the invalidation event as one parameter · text compare → a malformed id never
# faults the read
_AA_INVALIDATED_TRIAL_SQL = (
    "p.payload->>'aa_start_id' IN (SELECT i.payload->>'start_id' "
    "FROM core.autoagent_trial_ledger i WHERE i.event = %s)"
)
_OPEN_LIVE_TRIAL_SQL = (
    "SELECT p.agent, (p.payload->>'proposal_id')::bigint AS proposal_id " + _OPEN_LIVE_TRIAL_FROM
)
# held live trial: open, or won with its row pending (leaving pending ends it) · binds the event
_HELD_LIVE_TRIAL_SQL = (
    "SELECT p.agent, (p.payload->>'proposal_id')::bigint AS proposal_id "
    "FROM core.autoagent_trial_ledger p WHERE p.event = %s AND (NOT EXISTS ("
    "SELECT 1 FROM core.autoagent_trial_ledger d WHERE d.dedupe_key = p.trial_key || ':decision') "
    "OR EXISTS (SELECT 1 FROM core.autoagent_trial_ledger d, core.autoagent_proposals w "
    "WHERE d.dedupe_key = p.trial_key || ':decision' AND d.payload->'win' IS NOT NULL "
    "AND w.id = (p.payload->>'proposal_id')::bigint AND w.status = 'pending'))"
)
# per decided pre-registration: proposal id, outcome (one key per decision payload → min()), reason
# binds the win's reason, the pre-registration event, then the invalidation event
_DECIDED_TRIAL_SQL = (
    "SELECT (p.payload->>'proposal_id')::bigint AS proposal_id, k.outcome, "
    "CASE WHEN k.outcome = 'win' THEN %s::text "
    "ELSE decision.payload -> k.outcome ->> 'reason' END AS reason "
    "FROM core.autoagent_trial_ledger p "
    "JOIN core.autoagent_trial_ledger decision "
    "ON decision.dedupe_key = p.trial_key || ':decision' "
    "CROSS JOIN LATERAL (SELECT min(key) AS outcome "
    "FROM jsonb_object_keys(decision.payload) AS key) AS k "
    "WHERE p.event = %s AND jsonb_typeof(decision.payload) = 'object' "
    f"AND (NOT decision.payload ? 'win' OR {_AA_INVALIDATED_TRIAL_SQL})"
)
LIVE_TRIAL = SimpleNamespace(
    OPEN_SQL=_OPEN_LIVE_TRIAL_SQL,
    HELD_SQL=_HELD_LIVE_TRIAL_SQL,
    # open trials' pre-registration rows: id (canary salt) · recorded_at (unstarted origin) · :start
    CANARY_SQL=(
        "SELECT p.id, p.agent, p.trial_key, p.learning_pattern_id, p.payload, p.recorded_at, "
        "EXISTS ("
        "SELECT 1 FROM core.autoagent_trial_ledger s WHERE s.dedupe_key = p.trial_key || ':start') "
        + _OPEN_LIVE_TRIAL_FROM
        + " ORDER BY p.id"
    ),
    # a proposals-row predicate over the held statement; binds the event as one parameter
    IS_PROPOSAL_IN_TRIAL_SQL=(
        f"EXISTS (SELECT 1 FROM ({_HELD_LIVE_TRIAL_SQL}) AS held_trial "
        "WHERE held_trial.proposal_id = autoagent_proposals.id)"
    ),
    # an unstarted void's payload.void.reason; the doctor counts the void by this literal
    UNSTARTED_REASON="unstarted",
    # each held trial sized on an invalidated A/A start → its trial key; binds the
    # pre-registration event, the invalidation event, then the pre-registration event again
    INVALIDATED_SQL=(
        "SELECT p.trial_key FROM core.autoagent_trial_ledger p WHERE p.event = %s AND "
        + _AA_INVALIDATED_TRIAL_SQL
        + " AND (p.payload->>'proposal_id')::bigint IN (SELECT proposal_id FROM ("
        + _HELD_LIVE_TRIAL_SQL
        + ") AS held_trial)"
    ),
    # the payload.void.reason of a trial voided because its A/A start is invalidated
    AA_INVALIDATED_REASON="aa-invalidated",
    # open trial binding row: agent, trial key, pattern id, canary hash, commit and start instants
    BINDING_SQL=(
        "SELECT p.agent, p.trial_key, p.learning_pattern_id, p.payload->'canary'->>'text_sha256', "
        "p.recorded_at, (SELECT s.payload->>'started_at' FROM core.autoagent_trial_ledger s "
        "WHERE s.dedupe_key = p.trial_key || ':start' LIMIT 1) "
        + _OPEN_LIVE_TRIAL_FROM
        + " ORDER BY p.id"
    ),
    # one trial's recorded look payloads; the look dedupe key holds one row per look number
    LOOK_SQL=(
        "SELECT payload FROM core.autoagent_trial_ledger WHERE event = %s AND trial_key = %s"
    ),
)


def _pg_read_open_trials() -> dict[str, list[int]]:
    """Agent → proposal ids of its open live trials; raises on any PG fault."""
    return _pg_read_trials(LIVE_TRIAL.OPEN_SQL)


def _pg_read_held_trials() -> dict[str, list[int]]:
    """Agent → proposal ids of its held live trials; raises on any PG fault."""
    return _pg_read_trials(LIVE_TRIAL.HELD_SQL)


def _pg_read_trials(sql: str) -> dict[str, list[int]]:
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(sql, (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    trials: dict[str, list[int]] = defaultdict(list)
    for agent, proposal_id in rows:
        trials[agent].append(proposal_id)
    return dict(trials)


class ArmCount(NamedTuple):
    events: int
    units: int


class TrialArms(NamedTuple):
    control: ArmCount
    treatment: ArmCount


class ShadowRow(NamedTuple):
    event: str
    actor: str
    payload: dict
    dedupe_key: str


class Look(NamedTuple):
    number: int  # 1-based, in pre-registration order
    registration: Mapping[str, float]  # the pre-registered fraction, milestone and boundary


class LookAccrual(NamedTuple):
    tasks: int
    arms: TrialArms | None = None
    z: float | None = None  # the primary's reduction over its independent-spawn standard error


class StartedTrial(NamedTuple):
    """A judged, started live trial as its looks read it."""

    canary: TrialCanary  # its pre-registration row: identity, payload and the arm salt
    started_at: datetime  # the start record's instant


class CountInputs(NamedTuple):
    """What the re-delegation count reads at one cycle's looks of a trial."""

    spawns: Sequence[SpawnFacts]  # the trial agent's: every follow-up's source
    evaluated_at: datetime  # the pair windows' end → a window closed at or before it is counted
    recorded: Mapping[int, dict]  # the trial's recorded look payloads, by look number


class LookReadings(NamedTuple):
    """One cycle's readings of a trial, as each reached look's row carries them."""

    accrual: LookAccrual
    rises: Mapping[str, float | None]  # per harm check; None = undefined on this cycle's data
    redelegation: dict | None  # the cycle's count; None = every reached look already recorded


def run_shadow_stage(power: PowerResult, cycle_date: str, judged_trials: frozenset[str]) -> None:
    """Shadow engine: count power verdicts, record reached looks of live trials, take their
    look-time decisions.

    - rows: one power-pass-count per cycle date · one live look per reached look · at most one
      <live trial key>:decision per trial; no pre-registration — the push writes the live one
      with its bound candidate
    - judged_trials: the trial keys this cycle's trial stage judged and left open
      (run_trial_stage) → each of them with a start record takes its looks, whatever this
      cycle's power check said of its pattern; a trial outside the set — unjudged, voided or
      decided — or with no start record takes no look and no decision
    - decision: read at a look whose row landed in this cycle, looks in order on this
      cycle's accrual → a crossed harm check: harm stop; else z at or over the look's boundary:
      win; else the last registered look: retire, maximum-sample; the first decision ends the looks
    - a decision whose row landed — win, harm stop, retire or void: the trial's canary file
      removed in that cycle
    - horizon: a trial with no decision recorded this cycle, at its start + the horizon its
      pre-registration states → retire, horizon; no milestone needed
    - validity: where a harm stop, a win or a retire is due — never at a landed look with none
      of them — a void comes first, on the A/A's criteria over the trial's counted spawns: an
      imbalanced split once its minimum spawns are counted → void, arm-imbalance; else delivery
      under the floor on the treatment spawns, or to a control spawn → void, low-delivery; no
      treatment spawn and nothing delivered to control → none
    - a decision write fault: named WARN, the trial left open — of a recorded look only its
      stored harm verdicts are read again: a crossed one → that look's harm stop at the next
      cycle, a void first, ahead of every look; faulting again → WARN again, no look that
      cycle · a win or a maximum-sample retire is not read again, so a lost win can end as a
      retire
    - trial: identity and payload from its pre-registration row
    - units: the trial agent's spawns over the pair windows at this cycle's day anchor; units,
      arms and milestones run from the start record's second, so a spawn started before it is
      in no arm and no count
    - arms: each counted spawn under its arm recomputed from the pre-registration row's id,
      whatever the hook recorded; milestones on both arms' total, arms and z on the settled
      spawns alone
    - re-delegation count: on each look row, follow-ups per spawn at the pre-registered W over
      the spawns from the start record whose window closed by the pair windows' end, each under
      its recomputed arm; judged once per cycle for the reached looks no row records yet, by the
      pre-registered randomization test at the alpha spent through the highest reached look, its
      cut set on the crossings the latest recorded look's row carries; a crossed count: harm stop
    - a recorded look row without readable crossings: named WARN, no crossing at that look or
      any later one, labelled on the row · the recorded looks unreadable: named WARN, no look
      and no horizon retire for that trial this cycle
    - ledger or spawn read fault: named WARN, never a failed cycle; a faulted spawn read takes
      no look and no horizon retire this cycle · --dry-run: the caller skips the stage
    """
    if not HAS_PG_LOOP_WRITE:
        _warn_shadow("trial ledger unwritable: PG helper import failed", "no shadow row this cycle")
        return
    _write_power_pass_count(power, cycle_date)
    trials = _read_started_trials(judged_trials)
    if not trials:
        return
    windows = get_pair_windows(_get_utc_now())
    spawns = _read_look_spawns(trials, windows)
    if spawns is None:
        return
    for trial in trials:
        _write_trial_decision(trial, spawns, windows)


def _write_power_pass_count(power: PowerResult, cycle_date: str) -> None:
    _write_shadow_row(
        ShadowRow(
            TRIAL_LEDGER.EVENT.POWER_PASS_COUNT,
            TRIAL_LEDGER.ACTOR.SHADOW,
            power.counts,
            dedupe_key=f"power-pass-count:{cycle_date}",
        )
    )


def _write_trial_decision(
    trial: StartedTrial, spawns: Mapping[str, list[SpawnFacts]], windows: PairWindows
) -> None:
    """One started trial's looks this cycle, else its horizon retire; unread looks → neither."""
    recorded = _read_recorded_looks(trial.canary)
    if recorded is None:
        return
    agent_spawns = spawns.get(trial.canary.agent, [])
    counted = _get_counted_spawns(trial, agent_spawns, windows.end)
    count = CountInputs(agent_spawns, windows.end, recorded)
    if not _write_trial_looks(trial, counted, count):
        _write_horizon_decision(trial, counted)


def _read_recorded_looks(canary: TrialCanary) -> dict[int, dict] | None:
    """The trial's recorded look payloads by look number; None (WARN) on a fault."""
    try:
        return _read_look_payloads(canary.key)
    except Exception as exc:  # noqa: BLE001 — a ledger read fault never fails the cycle
        _warn_shadow(
            f"trial {canary.key}: recorded looks unreadable: {_describe_fault(exc)}",
            "no look for it this cycle",
        )
        return None


def _read_look_payloads(trial_key: str) -> dict[int, dict]:
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.LOOK_SQL, (TRIAL_LEDGER.EVENT.LIVE_LOOK, trial_key))
        rows = cur.fetchall()
    return {payload["look"]: payload for (payload,) in rows}


def _write_trial_looks(
    trial: StartedTrial, counted: Sequence[ArmedSpawn], count: CountInputs
) -> bool:
    """Record a judged, started trial's reached looks → True once a look-time decision is
    recorded; an unusable stored pre-registration → named WARN, nothing written for it."""
    try:
        return _write_shadow_looks(trial, counted, count)
    except (KeyError, TypeError, ValueError) as exc:
        _warn_shadow(
            f"trial {trial.canary.key}: stored pre-registration unusable: {_describe_fault(exc)}",
            "no look recorded for it this cycle",
        )
        return False


def get_trial_key(pattern: Pattern, detection_start: datetime) -> str:
    """64-hex sha256 of agent, learning_pattern_id, metric key and the pair's detection start."""
    parts = (pattern.agent, str(pattern.row_id), str(pattern.metric_key), detection_start.isoformat())
    return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()


class PreregistrationInputs(NamedTuple):
    """A bound candidate's inputs beside its power pass."""

    detection_start: datetime
    canary_text: str
    redelegation: dict  # the window row, get_redelegation_row


def get_preregistration_payload(power_pass: PowerPass, inputs: PreregistrationInputs) -> dict:
    """The trial's frozen sizing: trial_design's maximum and boundaries, look milestones on the required units."""
    baseline = power_pass.baseline
    boundaries = trial_design.get_boundaries()
    maximum = _get_maximum_sample_size(
        baseline.events, baseline.spawns, get_guardrail_count(power_pass.pattern.agent)
    )
    return {
        "metric_key": power_pass.pattern.metric_key,
        "detection_start": inputs.detection_start.isoformat(),
        "baseline": {"events": baseline.events, "spawns": baseline.spawns},
        "maximum_per_arm": maximum,
        "design_effect": power_pass.design_effect,
        "aa_start_id": power_pass.aa_start_id,
        "required_units": power_pass.required,
        "boundaries": list(boundaries),
        "looks": _get_looks(power_pass.required, boundaries),
        "task_window_seconds": SHADOW.TASK_WINDOW.total_seconds(),
        **_get_trial_inputs_payload(inputs, maximum),
        **_get_harm_payload(power_pass, inputs.detection_start, maximum),
    }


def _get_trial_inputs_payload(inputs: PreregistrationInputs, maximum: int | None) -> dict:
    """The proposal row's generator-input version: the ledger's mark of the trial's input set.

    Beside it the canary text and its sha256 — the trial stage writes exactly that text — and
    the re-delegation guardrail's window row beside its randomization test's parameters.
    """
    canary_text = inputs.canary_text
    return {
        "generator_input_version": GENERATOR_INPUT_VERSION,
        "horizon_days": trial_design.HORIZON_DAYS,
        "canary": {"text": canary_text, "text_sha256": _get_text_sha256(canary_text)},
        "redelegation": {
            **inputs.redelegation,
            "rise": _get_follow_up_rise(inputs.redelegation["follow_ups"]["sd"], maximum),
        },
        "redelegation_test": get_redelegation_test(),
    }


def get_redelegation_test() -> dict:
    """The count's randomization test as a trial pre-registers it: its re-draw count, its
    re-draw salt namespace, and whether look 1 can cross at that count — by the library's own
    budget for the first look."""
    test = REDELEGATION_ROW.TEST
    first_look = trial_design.get_randomization_look(
        [],
        get_arm=get_spawn_arm,
        salt_namespace=test.SALT_NAMESPACE,
        redraws=test.REDRAWS,
        fraction=trial_design.LOOK_FRACTIONS[0],
    )
    return {
        "redraws": test.REDRAWS,
        "salt_namespace": test.SALT_NAMESPACE,
        "is_first_look_reachable": first_look.budget > 0,
    }


def _get_follow_up_rise(sd: float | None, per_arm: int | None) -> dict:
    """The count's minimum detectable rise in follow-ups per spawn at design effect 1 and 2.

    None at both when the sd is None or 0 or the trial has no maximum: never 0, which would
    read as any rise detectable.
    """

    def get_rise(design_effect: int) -> float | None:
        if not sd or per_arm is None:
            return None
        return trial_design.get_follow_up_harm(sd, per_arm, design_effect=design_effect)

    return {
        "unit": "follow-ups per spawn",
        **{f"design_effect_{value}": get_rise(value) for value in HARM_CHECK.DESIGN_EFFECTS},
        "labels": list(REDELEGATION_ROW.RISE_LABELS),
    }


class RosterSpawns(NamedTuple):
    """The installed roster's spawns from the baseline start, MANIFEST aliases folded onto stems."""

    by_type: dict[str, list[SpawnFacts]]
    tool_budget: int  # the one-spawn budget a gap's spawn is judged overran at


class RosterSpawnRead:
    """The cycle's one roster spawn read: run on the first request, its spawns or its fault kept.

    Read only once a candidate reaches pre-registration; a failed read WARNs once and leaves
    every candidate of the cycle without a pre-registration.
    """

    def __init__(self, agents_dir: Path, windows: PairWindows, tool_budget: int) -> None:
        self._agents_dir = agents_dir
        self._windows = windows
        self._tool_budget = tool_budget
        self._is_read = False
        self._spawns: RosterSpawns | None = None

    def get_spawns(self) -> RosterSpawns | None:
        """The roster's spawns over [baseline start, D); None after a failed read."""
        if not self._is_read:
            self._is_read = True
            self._spawns = self._read_spawns()
        return self._spawns

    def _read_spawns(self) -> RosterSpawns | None:
        if not HAS_PG_PATTERN_READ:
            cause = "PG pattern reads unavailable (helper import failed)"
        else:
            roster = _agent_roster(self._agents_dir)
            start, end = self._windows.start.baseline, self._windows.end
            try:
                by_type = _read_aa_spawns(roster, _get_roster_names(roster), start, end)
            except Exception as exc:  # noqa: BLE001 — any read fault → no pre-registration
                cause = f"roster spawns unreadable: {_describe_fault(exc)}"
            else:
                return RosterSpawns(by_type, self._tool_budget)
        sys.stderr.write(
            f"[daemon-cycle] WARN: re-delegation window — {cause}; "
            "no live pre-registration this cycle\n"
        )
        return None


class PreregistrationSource(NamedTuple):
    """What a bound candidate's pre-registration is built from: the cycle's power, roster read."""

    power: PowerResult
    roster: RosterSpawnRead


# the re-delegation count's remaining blind spots, stated on every window row
REDELEGATION_ROW = SimpleNamespace(
    BLIND_SPOTS=(
        (
            "capture: a re-delegation later than W is not counted, and W comes from overran gaps "
            "that fan-out also feeds, so the true capture is unmeasured"
        ),
        (
            "watch: fan-out drift between the reference window and the watch enters the contrast; "
            "the reference install's watch calibration read the drift its history held, not its "
            "distribution, on period pairs whose separation is shorter than the design's — a "
            "horizon-long reference ending at the trial's start, a watch starting after the "
            "trial's run to graduation — so its no-crossing reading is a lower bound, not a pass"
        ),
        "scope: a re-delegation to another agent type, or in a new parent session, is not counted",
        (
            "unobserved: a spawn with no SubagentStop or no parent session is outside the count; "
            "the no-SubagentStop guardrail covers the first"
        ),
        "does less: a spawn that does less and is never re-delegated passes the count",
    ),
    RISE_LABELS=(
        (
            "unmeasured: no A/A writes a design-effect row for this guardrail, stated at design "
            "effect 1 and 2"
        ),
        (
            "model-based: the two-sample mean-shift formula, one-sided upward, at the trial's "
            "maximum sample"
        ),
        (
            "does not bound the randomization test's rise: the trial's test is the randomization "
            "test, and on the reference install its rise fell outside this bracket"
        ),
    ),
    # the reference install's read, shipped as a dated snapshot: both reference rows
    REFERENCE=SimpleNamespace(
        READ_DATE="2026-10-10",
        LABELS=SimpleNamespace(
            RISE=(
                "on four looks",
                "the reference install's, not the install's own",
                "measured on budget_overage trials",
                "on the calibration span's units",
                "two of five deciding agents read through look 2 only",
                "reference values only: no stop, size or power check reads them",
            ),
            STOP_SHIFT=(
                (
                    "the four-look false-stop share across the three agents read on four looks "
                    "and both assumed shapes of a win"
                ),
                (
                    "the shapes at the ends, both on one agent: 7.50 [6.38, 8.74] under a uniform "
                    "shortening of a win, 3.55 under a concentrated one"
                ),
                "the reference install's, not the install's own, and no install measures its own",
                (
                    "measured on the metric key budget_overage, so a trial on another primary key "
                    "carries these values labelled as that key's, not its own"
                ),
                (
                    "the two shapes are assumptions: which one a real win resembles has no "
                    "instrument before a live trial"
                ),
                "two of five deciding agents read through look 2 only",
                "reference values only: no stop, size or power check reads them",
            ),
        ),
    ),
    # the count's randomization test, frozen on each pre-registration
    TEST=SimpleNamespace(
        # an 11,300-member reference: look 1 admits one member, the four looks 565 — alpha 0.05 exactly
        REDRAWS=11_299,
        # a re-draw's salt is "<namespace>:<index>:" → never a decimal arm salt
        SALT_NAMESPACE="follow-up-redraw",
    ),
)


class FollowUpBaseline(NamedTuple):
    """The count's statistics: follow-ups per counted spawn; None = no reading."""

    n: int  # counted spawns
    mean: float | None
    sd: float | None  # None under two counted spawns


def get_redelegation_row(
    spawns: RosterSpawns, power_pass: PowerPass, windows: PairWindows
) -> dict:
    """W with its tier and gap count by `get_redelegation_window`, over the covered baseline.

    Spawns started at or after D are cut before the primitives, so no spawn from the trial's
    start on moves the row; the pool is every roster type's gaps, the trial's agent included.
    The gap window opens at the guardrail readings' covered start, so W reads no uncovered day.
    """
    cut = _get_spawns_before(spawns.by_type, windows.end)
    detection_start = windows.start.detection
    covered_start = _get_covered_start(detection_start, power_pass.provenance_start)
    gaps = get_overran_gaps(
        cut, Window(covered_start, detection_start), tool_budget=spawns.tool_budget
    )
    pooled_gaps = [gap for type_gaps in gaps.values() for gap in type_gaps]
    own_gaps = gaps.get(power_pass.pattern.agent, [])
    window = get_redelegation_window(own_gaps, pooled_gaps)
    follow_ups = _get_follow_up_baseline(
        cut, power_pass, windows, redelegation_window=timedelta(minutes=window.minutes)
    )
    return {
        **window._asdict(),
        "margin": _get_redelegation_margin(power_pass.baseline),
        "follow_ups": follow_ups._asdict(),
        **_get_baseline_coverage(windows.start, covered_start),
        **get_reference_rows(),
        "blind_spots": list(REDELEGATION_ROW.BLIND_SPOTS),
    }


def get_reference_rows() -> dict:
    """The count's rise and the stop shift as the reference install read them, on every install."""
    return {
        "reference_rise": {
            "unit": "multiple of the margin",
            "margin_multiples": [11, 26, 36],
            "mean_count_percent": [9, 19],
            "read_date": REDELEGATION_ROW.REFERENCE.READ_DATE,
            "labels": list(REDELEGATION_ROW.REFERENCE.LABELS.RISE),
        },
        "stop_shift": {
            "unit": "percent of true wins stopped falsely",
            "metric_key": "budget_overage",
            "false_stop_percent": [3.55, 7.50],
            "above_alpha_cell_percent": 7.50,
            "above_alpha_cell_interval_percent": [6.38, 8.74],
            "read_date": REDELEGATION_ROW.REFERENCE.READ_DATE,
            "labels": list(REDELEGATION_ROW.REFERENCE.LABELS.STOP_SHIFT),
        },
    }


def _get_spawns_before(
    spawns_by_type: Mapping[str, list[SpawnFacts]], end: datetime
) -> dict[str, list[SpawnFacts]]:
    return {
        agent_type: [spawn for spawn in agent_spawns if spawn.started_at < end]
        for agent_type, agent_spawns in spawns_by_type.items()
    }


def _get_follow_up_baseline(
    spawns_by_type: Mapping[str, list[SpawnFacts]],
    power_pass: PowerPass,
    windows: PairWindows,
    *,
    redelegation_window: timedelta,
) -> FollowUpBaseline:
    """Computed once, for the row and the count's rise: the guardrail readings' floor-half
    members that `get_follow_up_counts` counts at W evaluated at D, their follow-ups from every
    same-type spawn, whichever half."""
    detection_start = windows.start.detection
    member_ids = _get_member_ids(power_pass, detection_start)
    counts = [
        count
        for spawn, count in get_follow_up_counts(
            spawns_by_type,
            power_pass.pattern.agent,
            Window(windows.start.baseline, detection_start),
            redelegation_window=redelegation_window,
            evaluated_at=windows.end,
        )
        if spawn.agent_id in member_ids
    ]
    return FollowUpBaseline(
        len(counts),
        statistics.fmean(counts) if counts else None,
        statistics.stdev(counts) if len(counts) > 1 else None,
    )


def _get_member_ids(power_pass: PowerPass, detection_start: datetime) -> set[str | None]:
    """The guardrail readings' floor-half members, by agent id."""
    return {
        spawn.agent_id
        for spawn in _get_guardrail_members(
            power_pass.spawns, detection_start, power_pass.provenance_start
        )
    }


def _get_redelegation_margin(baseline: WindowCount) -> float | None:
    """D6's: the trial's absolute primary effect, read as follow-ups per spawn."""
    primary_rate = _get_primary_rate(baseline)
    if primary_rate is None:
        return None
    return trial_design.DEFAULT_RELATIVE_REDUCTION * primary_rate


def _get_primary_rate(baseline: WindowCount) -> float | None:
    return baseline.events / baseline.spawns if baseline.spawns else None


def _get_baseline_coverage(start: WindowStarts, covered_start: datetime) -> dict:
    """The baseline window and its covered part: the covered start, its days beside the span's."""
    return {
        "coverage": {
            "start": covered_start.isoformat(),
            "days": (start.detection - covered_start) / timedelta(days=1),
            "span_days": BASELINE.SPAN.days,
        },
        "baseline_window": {
            "start": start.baseline.isoformat(),
            "end": start.detection.isoformat(),
        },
    }


def _get_looks(required: float, boundaries: Sequence[float]) -> list[dict]:
    """One look per LOOK_FRACTIONS share: its milestone on the required units and its boundary."""
    return [
        {"fraction": fraction, "milestone": fraction * required, "boundary": boundary}
        for fraction, boundary in zip(trial_design.LOOK_FRACTIONS, boundaries)
    ]


def get_canary_text(diff: str) -> str:
    """The rendered canary block: the diff's added lines, '+' stripped, each with its newline.

    Removed and context lines are left out, so only an add-only diff's block is the bytes
    graduation adds to the body; pre-registration refuses any other diff.
    """
    return "".join(
        f"{line[1:]}\n" for kind, line in _get_diff_line_kinds(diff) if kind == "added"
    )


def _get_harm_payload(
    power_pass: PowerPass, detection_start: datetime, maximum: int | None
) -> dict:
    """Both samples, k and the harm checks, on the agent's own baseline rates."""
    baseline = power_pass.baseline
    guardrail_count = get_guardrail_count(power_pass.pattern.agent)
    primary_rate = _get_primary_rate(baseline)
    readings = get_guardrail_baseline(
        power_pass.spawns, detection_start, power_pass.provenance_start
    )
    checks = get_harm_checks(
        power_pass.pattern.metric_key,
        readings,
        HarmSizing(
            primary_rate, maximum, guardrail_count, power_pass.guardrail_design_effects
        ),
    )
    samples = _get_samples(baseline.events, baseline.spawns)
    return {
        "samples": samples,
        "guardrail_count": guardrail_count,
        "harm_checks": checks,
    }


def _get_samples(events: int, spawns: int) -> dict:
    """The efficacy and primary-harm per-arm samples the payload states; None outside (0, 1)."""
    if not 0 < events < spawns:
        return {"efficacy": None, "harm": None}
    rate = events / spawns
    return {
        "efficacy": trial_design.get_maximum_sample_size(rate),
        "harm": trial_design.get_harm_sample_size(rate),
    }


class GuardrailBaseline(NamedTuple):
    """An agent's own baseline readings its guardrail harm checks are stated on; None = no reading."""

    no_stop_rate: float | None  # spawns ending without a SubagentStop
    verified_fail_rate: float | None  # over graded rows; None = no row graded
    tool_use: ToolUseBaseline


class ToolUseBaseline(NamedTuple):
    """Recorded tool uses per spawn; None = no reading."""

    mean: float | None
    sd: float | None  # None under two recorded readings


class HarmSizing(NamedTuple):
    """What a trial's harm checks are sized on: the primary's rate, the per-arm sample, k and the
    guardrail design effects the no-SubagentStop leg and its proxy line are stated at."""

    primary_rate: float | None
    per_arm: int | None
    guardrail_count: int
    design_effects: GuardrailDesignEffects = GuardrailDesignEffects(None, None)


class HarmStage(NamedTuple):
    """One check's per-stage inputs: the per-arm sample both stages size on, each stage's α, and
    the design effect it is stated at — None states it at the unmeasured bracket."""

    per_arm: int | None
    alpha: StageAlpha
    design_effect: float | None = None


class StageAlpha(NamedTuple):
    trial: float
    watch: float  # a guardrail's family share 0.05/k; the primary's own trial α


# harm-check constants: the design-effect bracket, k per family, reading labels, guardrail names
HARM_CHECK = SimpleNamespace(
    DESIGN_EFFECTS=(1, 2),  # an unmeasured design effect's bracket
    DESIGN_EFFECT_LABEL=SimpleNamespace(
        UNMEASURED="unmeasured: no design-effect row from a passed A/A, stated at design effect 1 and 2",
        PROXY="proxy — union definition, not used for sizing or stopping",
    ),
    GUARDRAIL_COUNT=SimpleNamespace(CODE=4, OTHER=3),
    # verified_fail's baseline label: unread ≠ a measured zero
    READING=SimpleNamespace(
        READ="read",
        UNREAD="unread: no baseline outcome row carries a grader_verdict",
    ),
    GUARDRAIL=SimpleNamespace(
        TOOL_USE="tool_use",
        NO_STOP="no_subagent_stop",
        VERIFIED_FAIL=GRADER_VERDICT_FAIL,
        REDELEGATION="redelegation",
    ),
)


def get_guardrail_count(agent: str) -> int:
    """k of the agent's guardrail family: 3 where the scope map names a non-DEV scope file, else 4.

    k decides the watch share 0.05/k, whether the verified_fail guardrail exists and the trial
    maximum's growth; an agent the map does not name takes 4.
    """
    scope_file = _AGENT_SCOPE_MAP.get(agent)
    if scope_file is not None and scope_file != _DEV_SCOPE_FILE:
        return HARM_CHECK.GUARDRAIL_COUNT.OTHER
    return HARM_CHECK.GUARDRAIL_COUNT.CODE


def get_guardrail_baseline(
    spawns: Iterable[SpawnFacts],
    detection_start: datetime,
    provenance_start: datetime | None,
) -> GuardrailBaseline:
    """Readings over the floor half of the provenance-covered baseline: the spawns the primary counts.

    verified_fail counts only outcome rows with a non-None grader_verdict: a row the grader
    has not reached sits in neither count, and none graded leaves it unread (None), never a
    measured zero.
    """
    members = _get_guardrail_members(spawns, detection_start, provenance_start)
    graded = [
        row
        for spawn in members
        for row in spawn.outcomes
        if row.get("grader_verdict") is not None
    ]
    return GuardrailBaseline(
        _get_share(sum(not spawn.has_subagent_stop for spawn in members), len(members)),
        _get_share(
            sum(row["grader_verdict"] == GRADER_VERDICT_FAIL for row in graded),
            len(graded),
        ),
        _get_tool_use_baseline(members),
    )


def _get_guardrail_members(
    spawns: Iterable[SpawnFacts],
    detection_start: datetime,
    provenance_start: datetime | None,
) -> list[SpawnFacts]:
    """The floor half of the provenance-covered baseline."""
    start = _get_covered_start(detection_start, provenance_start)
    return [
        spawn
        for spawn in spawns
        if spawn.agent_id is not None
        and start <= spawn.started_at < detection_start
        and is_floor_half(spawn.agent_id)
    ]


def _get_covered_start(detection_start: datetime, provenance_start: datetime | None) -> datetime:
    """The baseline's provenance-covered start; no provenance start covers nothing."""
    covered_start = detection_start if provenance_start is None else provenance_start
    return max(detection_start - BASELINE.SPAN, covered_start)


def _get_tool_use_baseline(spawns: list[SpawnFacts]) -> ToolUseBaseline:
    tool_uses = [
        spawn.tool_use_actual for spawn in spawns if spawn.tool_use_actual is not None
    ]
    return ToolUseBaseline(
        statistics.fmean(tool_uses) if tool_uses else None,
        statistics.stdev(tool_uses) if len(tool_uses) > 1 else None,
    )


def _get_share(count: int, total: int) -> float | None:
    return count / total if total else None


def get_harm_checks(
    metric_key: str, readings: GuardrailBaseline, sizing: HarmSizing
) -> dict:
    """Per harm check its D6 margin, and per stage its R74 α and minimum detectable harm at that α.

    Each guardrail also states the watch's widening over the trial (R226); verified_fail is a
    guardrail only, present at k 4, its row labelled read or unread; re-delegation states its
    α shares and model-based widening here, its margin elsewhere.
    """
    if metric_key not in METRIC_KEYS:
        raise ValueError(f"harm checks: {metric_key!r} is not a primary metric key")
    alpha = trial_design.DEFAULT_ALPHA
    stage = HarmStage(sizing.per_arm, StageAlpha(alpha, alpha / sizing.guardrail_count))
    names = HARM_CHECK.GUARDRAIL
    guardrails = _get_rate_guardrails(readings, sizing, stage)
    guardrails[names.TOOL_USE] = _get_tool_use_check(
        readings.tool_use, stage, is_upward=metric_key == METRIC_BUDGET_OVERAGE
    )
    guardrails[names.REDELEGATION] = _get_redelegation_check(stage.alpha)
    primary = _get_rate_row(
        sizing.primary_rate,
        1 + trial_design.DEFAULT_RELATIVE_RISE,
        HarmStage(sizing.per_arm, StageAlpha(alpha, alpha)),
    )
    return {"primary": {"metric_key": metric_key, **primary}, "guardrails": guardrails}


def _get_rate_guardrails(
    readings: GuardrailBaseline, sizing: HarmSizing, stage: HarmStage
) -> dict:
    """The leg's check, and at k 4 verified_fail's, labelled read or unread."""
    names = HARM_CHECK.GUARDRAIL
    guardrails = {names.NO_STOP: _get_no_stop_check(readings, sizing, stage)}
    if sizing.guardrail_count != HARM_CHECK.GUARDRAIL_COUNT.CODE:
        return guardrails
    row = _get_rate_check(
        readings.verified_fail_rate, 1 + trial_design.DEFAULT_RELATIVE_RISE, stage
    )
    row["reading"] = (
        HARM_CHECK.READING.UNREAD
        if readings.verified_fail_rate is None
        else HARM_CHECK.READING.READ
    )
    guardrails[names.VERIFIED_FAIL] = row
    return guardrails


def _get_no_stop_check(
    readings: GuardrailBaseline, sizing: HarmSizing, stage: HarmStage
) -> dict:
    """The leg at its measured design effect, or at the bracket with the union row's proxy line."""
    margin = _get_no_stop_margin(sizing.primary_rate, readings.no_stop_rate)
    measured, proxy = sizing.design_effects
    row = _get_rate_check(
        readings.no_stop_rate, margin, stage._replace(design_effect=measured)
    )
    if measured is None and proxy is not None:
        stated = _get_rate_row(
            readings.no_stop_rate, margin, stage._replace(design_effect=proxy)
        )
        row["proxy"] = {
            "label": HARM_CHECK.DESIGN_EFFECT_LABEL.PROXY,
            "design_effect": proxy,
            "minimum_detectable": {
                name: stated[name]["minimum_detectable"]["design_effect_measured"]
                for name in ("trial", "watch")
            },
        }
    return row


def _get_no_stop_margin(
    primary_rate: float | None, no_stop_rate: float | None
) -> float:
    """The stricter of the 30% rise and the trial's absolute primary effect, a fold at the leg's own rate."""
    relative = 1 + trial_design.DEFAULT_RELATIVE_RISE
    if not primary_rate or not no_stop_rate:
        return relative
    absolute = trial_design.DEFAULT_RELATIVE_REDUCTION * primary_rate
    return min(relative, 1 + absolute / no_stop_rate)


def _get_rate_check(rate: float | None, margin: float, stage: HarmStage) -> dict:
    row = _get_rate_row(rate, margin, stage)
    row["widening"] = _get_widening(row, origin=1.0)
    row["design_effect"] = _get_design_effect_line(stage.design_effect)
    return row


def _get_design_effect_line(design_effect: float | None) -> dict:
    if design_effect is None:
        return {"basis": "unmeasured", "label": HARM_CHECK.DESIGN_EFFECT_LABEL.UNMEASURED}
    return {"basis": "measured", "value": design_effect}


def _get_rate_row(rate: float | None, margin: float, stage: HarmStage) -> dict:
    """Fold rise per stage at its α; None: no rate in (0, 1), no sample or no detectable rise."""

    def get_harm(alpha: float, design_effect: float) -> float | None:
        if rate is None or not 0 < rate < 1 or stage.per_arm is None:
            return None
        fold = trial_design.get_rate_harm(
            rate, stage.per_arm, alpha=alpha, design_effect=design_effect
        )
        return None if math.isinf(fold) else fold

    return {
        "unit": "fold rise",
        "baseline_rate": rate,
        "margin": margin,
        **_get_stages(stage, 1, get_harm),
    }


def _get_tool_use_check(
    tool_use: ToolUseBaseline, stage: HarmStage, *, is_upward: bool
) -> dict:
    """Upward only on an overage-primary trial, either way otherwise, in both stages (D6)."""
    sides, mean = (1 if is_upward else 2), tool_use.mean

    def get_harm(alpha: float, design_effect: float) -> float | None:
        if not tool_use.sd or stage.per_arm is None:
            return None
        return trial_design.get_tool_use_harm(
            tool_use.sd,
            stage.per_arm,
            is_overage_primary=is_upward,
            alpha=alpha,
            design_effect=design_effect,
        )

    row = {
        "unit": "tool uses",
        "baseline_mean": mean,
        "margin": None if mean is None else trial_design.DEFAULT_RELATIVE_RISE * mean,
        **_get_stages(stage, sides, get_harm),
    }
    row["widening"] = _get_widening(row, origin=0.0)
    row["design_effect"] = _get_design_effect_line(stage.design_effect)
    return row


def _get_redelegation_check(alpha: StageAlpha) -> dict:
    drift = _get_drift_widening(alpha.watch, sides=1)
    return {
        "trial": {"alpha": alpha.trial},
        "watch": {"alpha": alpha.watch},
        # a mean shift like the band → widens by the drift ratio itself
        "widening": {
            "basis": "model-based",
            "own_unit": {
                f"design_effect_{value}": drift["fixed_sample"]
                for value in HARM_CHECK.DESIGN_EFFECTS
            },
            "drift": drift,
        },
    }


def _get_stages(
    stage: HarmStage, sides: int, get_harm: Callable[[float, float], float | None]
) -> dict:
    """The trial and the watch stage, each at its own α and the stage's design effect."""
    return {
        name: _get_stage(
            value,
            sides,
            _get_minimum_detectable(
                lambda design_effect, value=value: get_harm(value, design_effect),
                stage.design_effect,
            ),
        )
        for name, value in stage.alpha._asdict().items()
    }


def _get_stage(alpha: float, sides: int, minimum_detectable: dict) -> dict:
    return {
        "alpha": alpha,
        "sides": sides,
        "alpha_per_side": alpha / sides,
        "minimum_detectable": minimum_detectable,
    }


def _get_minimum_detectable(
    get_harm: Callable[[float], float | None], design_effect: float | None
) -> dict:
    """A measured design effect alone, else the unmeasured bracket's values."""
    if design_effect is None:
        return {
            f"design_effect_{value}": get_harm(value) for value in HARM_CHECK.DESIGN_EFFECTS
        }
    return {"design_effect_measured": get_harm(design_effect)}


def _get_widening(row: dict, *, origin: float) -> dict:
    """The watch over the trial at equal sample: in the check's own unit (excess over ``origin``), and on the drift scale."""
    trial, watch = (
        row["trial"]["minimum_detectable"],
        row["watch"]["minimum_detectable"],
    )
    own_unit = {
        key: None
        if trial[key] is None or watch[key] is None
        else (watch[key] - origin) / (trial[key] - origin)
        for key in trial
    }
    drift = _get_drift_widening(row["watch"]["alpha"], row["watch"]["sides"])
    return {"own_unit": own_unit, "drift": drift}


def _get_drift_widening(watch_alpha: float, sides: int) -> dict:
    """Shipped fixed-sample drift ratio, and the ratio with each α's four-look inflation (per side)."""
    is_upward = sides == 1

    def get_drift(alpha: float) -> float:
        return trial_design.get_tool_use_harm(
            1.0, 1.0, is_overage_primary=is_upward, alpha=alpha
        )

    fixed = get_drift(watch_alpha) / get_drift(trial_design.DEFAULT_ALPHA)
    inflation = trial_design.get_inflation_factor(
        alpha=watch_alpha / sides
    ) / trial_design.get_inflation_factor(alpha=trial_design.DEFAULT_ALPHA / sides)
    return {"fixed_sample": fixed, "four_look": fixed * math.sqrt(inflation)}


def get_look_payload(look: Look, accrual: LookAccrual) -> dict:
    """One reached look: accrual beside its boundary; with arm data, the primary's z too."""
    payload: dict = {
        "look": look.number,
        "fraction": look.registration["fraction"],
        "milestone": look.registration["milestone"],
        "boundary": look.registration["boundary"],
        "accrued_tasks": accrual.tasks,
    }
    if accrual.arms is not None:
        payload["arms"] = {name: arm._asdict() for name, arm in accrual.arms._asdict().items()}
        payload["z"] = accrual.z
    return payload


def _get_pooled_z(arms: TrialArms) -> float | None:
    """Pooled two-proportion z, a reduction (control rate above treatment) positive; None without variance."""
    control, treatment = arms
    if control.units <= 0 or treatment.units <= 0:
        return None
    pooled = (control.events + treatment.events) / (control.units + treatment.units)
    variance = pooled * (1 - pooled) * (1 / control.units + 1 / treatment.units)
    if variance <= 0:
        return None
    return (control.events / control.units - treatment.events / treatment.units) / math.sqrt(variance)


def _read_started_trials(judged_trials: frozenset[str]) -> list[StartedTrial] | None:
    """Each trial in ``judged_trials`` with a readable start record, from its pre-registration
    row; none judged → no read; None (WARN) on a fault."""
    if not judged_trials:
        return []
    try:
        canaries = {trial.key: trial for trial in _read_trial_canaries()}
        bindings = list(_read_trial_bindings().values())
    except Exception as exc:  # noqa: BLE001 — a ledger read fault never fails the cycle
        _warn_shadow(f"trial starts unreadable: {_describe_fault(exc)}", "no look this cycle")
        return None
    return [
        StartedTrial(canaries[binding.key], binding.started_at)
        for binding in bindings
        if binding.key in judged_trials
        and binding.key in canaries
        and binding.started_at is not None
    ]


def _read_look_spawns(
    trials: list[StartedTrial], windows: PairWindows
) -> Mapping[str, list[SpawnFacts]] | None:
    """Each trial agent's spawns over the pair windows; None (WARN) on a fault, or when the
    trial_design import failed — the look's z reads that module."""
    if _TRIAL_DESIGN_IMPORT_EXC is not None:
        cause = f"trial_design import failed: {_describe_fault(_TRIAL_DESIGN_IMPORT_EXC)}"
    else:
        agents = sorted({trial.canary.agent for trial in trials})
        try:
            return _pg_read_spawn_facts(agents, windows)[1]
        except Exception as exc:  # noqa: BLE001 — a spawn read fault never fails the cycle
            cause = f"trial spawns unreadable: {_describe_fault(exc)}"
    _warn_shadow(cause, "no look this cycle")
    return None


def _write_shadow_looks(
    trial: StartedTrial, counted: Sequence[ArmedSpawn], inputs: CountInputs
) -> bool:
    """The harm stop a recorded look left unwritten, else the reached looks in order on this
    cycle's accrual, each row with the cycle's re-delegation count and harm checks → True once
    a decision is recorded: at a look whose row lands, a validity void ahead of its harm stop,
    win or maximum-sample retire."""
    canary = trial.canary
    stop = _get_recorded_harm_stop(canary, inputs.recorded)
    if stop is not None:
        number, decision = stop
        void = _get_validity_void(canary, counted)
        # written or faulted, it ends the cycle's looks → no later look can win over a due stop
        return _write_look_time_decision(canary, void or decision, f"look {number}")
    accrual = _get_look_accrual(trial, counted)
    looks = canary.payload["looks"]
    reached = _get_reached_looks(looks, accrual)
    count = _get_look_count(trial, reached, inputs)
    readings = LookReadings(accrual, _get_harm_rises(counted, accrual), count)
    for look in reached:
        payload = _get_live_look_payload(canary, look, readings)
        # read before the row lands → an unusable boundary or harm check records no look
        decision = _get_look_decision(canary, payload, is_last=look.number == len(looks))
        row = _get_live_look_row(canary, look, payload)
        # 0 = a look already recorded, None = a faulted write → no decision on any later data
        if _write_shadow_row(row, canary) != 1 or decision is None:
            continue
        void = _get_validity_void(canary, counted)
        return _write_look_time_decision(canary, void or decision, f"look {look.number}")
    return False


def _get_reached_looks(looks: Sequence[Mapping[str, float]], accrual: LookAccrual) -> list[Look]:
    """The pre-registered looks, in order, whose milestone the accrual's total tasks reach."""
    return list(
        takewhile(
            lambda look: accrual.tasks >= look.registration["milestone"],
            starmap(Look, enumerate(looks, start=1)),
        )
    )


def _get_live_look_row(canary: TrialCanary, look: Look, payload: dict) -> ShadowRow:
    return ShadowRow(
        TRIAL_LEDGER.EVENT.LIVE_LOOK,
        TRIAL_LEDGER.ACTOR.LIVE,
        payload,
        dedupe_key=f"{canary.key}:look:{look.number}",
    )


def _get_live_look_payload(canary: TrialCanary, look: Look, readings: LookReadings) -> dict:
    """A live look's row: its accrual beside its boundary, the cycle's re-delegation count,
    its harm checks."""
    return {
        **get_look_payload(look, readings.accrual),
        "redelegation": readings.redelegation,
        "harm": _get_look_harm(canary, look, readings),
    }


def _get_look_decision(canary: TrialCanary, payload: dict, *, is_last: bool) -> dict | None:
    """The decision a landing look takes, a validity void aside: the harm stop of its crossed
    checks, else the win at or over the boundary, else the last look's maximum-sample retire;
    None = none due."""
    crossed = [name for name, check in payload["harm"].items() if check["is_crossed"]]
    if crossed:
        return _get_harm_stop(canary, crossed)
    z = payload.get("z")
    if z is not None and z >= payload["boundary"]:
        return {"win": payload}
    if is_last:
        return {"retire": {"reason": "maximum-sample", "agent": canary.agent}}
    return None


def _get_harm_stop(canary: TrialCanary, crossed: Sequence[str]) -> dict:
    """The harm stop naming one crossed check: the primary's ahead of a guardrail's, guardrails
    by name."""
    reason = min(crossed, key=lambda name: (name != "primary", name))
    return {"harm": {"reason": reason, "agent": canary.agent}}


def _get_recorded_harm_stop(
    canary: TrialCanary, recorded: Mapping[int, dict]
) -> tuple[int, dict] | None:
    """The earliest recorded look whose row stores a crossed harm check, beside its harm stop:
    the verdict judged once, at its landing, read as stored — never judged on later data. A row
    whose harm, or a check in it, is no dict stores none, as a row without the key."""
    for number in sorted(recorded):
        harm = recorded[number].get("harm")
        checks = harm.items() if isinstance(harm, dict) else ()
        crossed = [
            name
            for name, check in checks
            if isinstance(check, dict) and check.get("is_crossed") is True
        ]
        if crossed:
            return number, _get_harm_stop(canary, crossed)
    return None


def _get_harm_rises(
    counted: Sequence[ArmedSpawn], accrual: LookAccrual
) -> dict[str, float | None]:
    """Each harm check's treatment-minus-control difference over its independent-spawn standard
    error, a rise positive, on the settled spawns the check reads: every one for the primary
    and the no-SubagentStop leg, those with a recorded tool_use line, those with a graded
    outcome row; None = undefined on this cycle's data."""
    names = HARM_CHECK.GUARDRAIL
    settled = _get_settled_spawns(counted)
    reductions = {
        "primary": accrual.z,
        names.NO_STOP: _get_look_z(settled, lambda spawn: not spawn.has_subagent_stop),
        names.TOOL_USE: _get_look_z(settled, lambda spawn: spawn.tool_use_actual),
        names.VERIFIED_FAIL: _get_look_z(settled, _get_verified_fail),
    }
    return {name: None if z is None else -z for name, z in reductions.items()}


def _get_verified_fail(spawn: SpawnFacts) -> bool | None:
    """Whether a graded outcome row of the spawn failed verification; None = none graded, as
    the baseline leaves an ungraded row in neither count."""
    verdicts = [row.get("grader_verdict") for row in spawn.outcomes]
    graded = [verdict for verdict in verdicts if verdict is not None]
    return GRADER_VERDICT_FAIL in graded if graded else None


def _get_look_harm(canary: TrialCanary, look: Look, readings: LookReadings) -> dict:
    """Per harm check the pre-registration states, this look's verdict: its rise beside the
    O'Brien-Fleming-type boundary of the check's per-side alpha over the registered looks,
    crossed at or over it — either way on a two-sided band; the re-delegation count carries
    the cycle's own verdict, a muted or absent count not crossed."""
    stated = canary.payload["harm_checks"]
    fractions = [registration["fraction"] for registration in canary.payload["looks"]]
    count = readings.redelegation
    harm = {HARM_CHECK.GUARDRAIL.REDELEGATION: {"is_crossed": bool(count and count["is_crossed"])}}
    for name, check in {"primary": stated["primary"], **stated["guardrails"]}.items():
        if name in harm:
            continue
        stage, rise = check["trial"], readings.rises[name]
        boundary = trial_design.get_boundaries(
            alpha=stage["alpha_per_side"], look_fractions=fractions
        )[look.number - 1]
        reach = rise if rise is None or stage["sides"] == 1 else abs(rise)
        harm[name] = {
            "z": rise,
            "boundary": boundary,
            "sides": stage["sides"],
            "is_crossed": reach is not None and reach >= boundary,
        }
    return harm


def _get_look_count(
    trial: StartedTrial, reached: Sequence[Look], inputs: CountInputs
) -> dict | None:
    """The re-delegation count for the reached looks no row records yet: judged once, on this
    cycle's data, at the alpha spent through the highest reached look, its cut set on the
    crossings the latest recorded look carries; None when every reached look is recorded — a
    recorded look is never judged again."""
    if all(look.number in inputs.recorded for look in reached):
        return None
    payload = trial.canary.payload
    test = payload["redelegation_test"]
    clusters = _get_follow_up_clusters(trial, inputs)
    carried = _get_carried_crossings(trial.canary, inputs.recorded)
    judged = None if carried is None else trial_design.get_randomization_look(
        clusters,
        get_arm=get_spawn_arm,
        salt_namespace=test["salt_namespace"],
        redraws=test["redraws"],
        fraction=reached[-1].registration["fraction"],
        crossed=carried,
    )
    return {
        "window_minutes": payload["redelegation"]["minutes"],
        "arms": _get_follow_up_arms(clusters),
        "reference": test["redraws"] + 1,
        **_get_crossing_payload(judged),
    }


def _get_follow_up_clusters(
    trial: StartedTrial, inputs: CountInputs
) -> list[list[tuple[str, int, float]]]:
    """Per parent session, each closed-window spawn from the start record's second with its
    recomputed arm and its follow-ups at the pre-registered W; an `unknown` id is in no arm."""
    canary = trial.canary
    counts = get_follow_up_counts(
        {canary.agent: inputs.spawns},
        canary.agent,
        Window(trial.started_at.replace(microsecond=0), inputs.evaluated_at),
        redelegation_window=timedelta(minutes=canary.payload["redelegation"]["minutes"]),
        evaluated_at=inputs.evaluated_at,
    )
    clusters: dict[str | None, list[tuple[str, int, float]]] = defaultdict(list)
    for spawn, follow_ups in counts:
        if spawn.agent_id is not None:
            arm = get_spawn_arm(canary.salt_id, spawn.agent_id)
            clusters[spawn.session_id].append((spawn.agent_id, arm, float(follow_ups)))
    return list(clusters.values())


def _get_follow_up_arms(clusters: Sequence[Sequence[tuple[str, int, float]]]) -> dict:
    """Per arm: its counted spawns, their follow-ups, and how many of them were followed at all."""
    arms = {name: {"spawns": 0, "follow_ups": 0, "followed": 0} for name in TrialArms._fields}
    for cluster in clusters:
        for _, arm, follow_ups in cluster:
            row = arms[TrialArms._fields[arm]]
            row["spawns"] += 1
            row["follow_ups"] += int(follow_ups)
            row["followed"] += follow_ups > 0
    return arms


def _get_carried_crossings(canary: TrialCanary, recorded: Mapping[int, dict]) -> list[int] | None:
    """The reference members crossed at or before the latest recorded look, as its row holds
    them; no look recorded → none; None (WARN) when that row holds no readable set."""
    if not recorded:
        return []
    latest = max(recorded)
    count = recorded[latest].get("redelegation")
    crossed = count.get("crossed") if isinstance(count, dict) else None
    if isinstance(crossed, list) and all(type(member) is int for member in crossed):
        return crossed
    _warn_shadow(
        f"trial {canary.key}: look {latest}'s row holds no readable crossings",
        "no re-delegation crossing at this look",
    )
    return None


def _get_crossing_payload(look: trial_design.RandomizationLook | None) -> dict:
    """The count's verdict as the look row carries it; None = the carried crossings were
    unreadable → no crossing, and none carried on."""
    if look is None:
        return {
            "statistic": None,
            "critical": None,
            "crossed": None,
            "is_crossed": False,
            "label": "unreadable-earlier-look",
        }
    return {
        "statistic": look.statistic,
        "critical": look.critical,
        "crossed": sorted(look.crossed),
        "is_crossed": look.is_crossed,
        "label": None if look.statistic is not None else "undefined",
    }


def _get_validity_void(canary: TrialCanary, counted: Sequence[ArmedSpawn]) -> dict | None:
    """The void due ahead of a harm stop, a win or a retire, on the A/A's criteria over the
    trial's counted spawns: an imbalanced split once BALANCE.MINIMUM_SPAWNS are counted, else
    delivery under MINIMUM_DELIVERY_PERCENT of the treatment spawns or to a control spawn; no
    treatment spawn and nothing delivered to control → None."""
    armed = {canary.agent: counted}
    delivery = get_aa_delivery_criterion(armed)
    is_delivery_read = delivery.detail["treatment"] or delivery.detail["control_delivered"]
    if canary.agent in get_aa_balance_criterion(armed).detail["failed"]:
        reason = "arm-imbalance"
    elif delivery.verdict == AA.VERDICT.FAIL and is_delivery_read:
        reason = "low-delivery"
    else:
        return None
    return {"void": {"reason": reason, "agent": canary.agent}}


def _write_horizon_decision(trial: StartedTrial, counted: Sequence[ArmedSpawn]) -> None:
    """At the start record + the horizon the pre-registration states: a validity void, else
    its horizon retire; no readable horizon → named WARN, no decision."""
    canary = trial.canary
    horizon_days = canary.payload.get("horizon_days") if isinstance(canary.payload, dict) else None
    try:
        # parsed as _is_unstarted_past_bound parses it
        if isinstance(horizon_days, bool) or not horizon_days > 0:
            raise ValueError("not a positive day count")
        bound = trial.started_at + timedelta(days=horizon_days)
    except (TypeError, ValueError, OverflowError):
        _warn_shadow(
            f"trial {canary.key}: {canary.agent}'s pre-registration states no horizon "
            f"({horizon_days!r})",
            "no horizon retire",
        )
        return
    if _get_utc_now() >= bound:
        retire = {"retire": {"reason": "horizon", "agent": canary.agent}}
        void = _get_validity_void(canary, counted)
        _write_look_time_decision(canary, void or retire, "its horizon")


def _write_look_time_decision(canary: TrialCanary, payload: dict, occasion: str) -> bool:
    """The trial's decision row, its one top-level key the outcome → True unless the write
    faulted: named WARN, the trial left open. A decision whose row landed removes the trial's
    canary file."""
    (outcome,) = payload
    # a win is sealed inside its own object → graduation applies only a win the daemon wrote
    payload = _seal_live_decision(canary.key, canary.agent, payload, canary.payload)
    try:
        landed = _write_live_decision(canary.key, canary.agent, canary.pattern_id, payload)
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        _warn_shadow(
            f"trial {canary.key}: {outcome} decision at {occasion} not recorded: {_describe_fault(exc)}",
            "the trial stays open",
        )
        return False
    result = "recorded" if landed else f"not written ({_DECISION_UNLANDED})"
    sys.stderr.write(
        f"[daemon-cycle] INFO: shadow stage — trial {canary.key}: {outcome} decision at {occasion} "
        f"{result}\n"
    )
    if landed:
        path = _get_canary_path(canary.agent)
        _delete_canaries(
            [path], f"trial {canary.key}: {outcome} decided", STAGE_AREA.SHADOW
        )
    return True


def _get_counted_spawns(
    trial: StartedTrial, spawns: list[SpawnFacts], window_end: datetime
) -> list[ArmedSpawn]:
    """The trial agent's spawns counted from the start record, each under its recomputed arm."""
    # started_at is whole seconds → floored start keeps a first-second spawn, as _bind_to_open_aa
    start = trial.started_at.replace(microsecond=0)
    salt_id = trial.canary.salt_id
    return [
        ArmedSpawn(spawn, get_spawn_arm(salt_id, spawn.agent_id))
        for spawn in spawns
        if spawn.agent_id is not None and start <= spawn.started_at < window_end
    ]


def _get_look_accrual(trial: StartedTrial, counted: Sequence[ArmedSpawn]) -> LookAccrual:
    """Both arms' total tasks over the counted spawns; of the settled ones, each arm with the
    primary event per spawn, and the primary's z."""
    payload = trial.canary.payload
    is_event = _get_aa_event_test(payload["metric_key"], get_tool_budget(os.environ))
    tasks = get_tasks((item.spawn for item in counted), SHADOW.TASK_WINDOW)
    settled = _get_settled_spawns(counted)
    return LookAccrual(len(tasks), _get_aa_arms(settled, is_event), _get_look_z(settled, is_event))


def _get_settled_spawns(counted: Sequence[ArmedSpawn]) -> list[ArmedSpawn]:
    """The counted spawns with an outcome to read: one that may still be running has none yet
    → in no arm, as get_aa_looks."""
    now = _get_utc_now()
    return [item for item in counted if not is_pending(item.spawn, now)]


def _get_look_z(
    items: Sequence[ArmedSpawn], get_value: Callable[[SpawnFacts], float | None]
) -> float | None:
    """The reduction (control mean of a spawn's value above treatment's positive) over its
    independent-spawn standard error, whatever the spawns' sessions; None when undefined. A
    spawn whose value is None is in neither arm."""
    values = [(item.arm, get_value(item.spawn)) for item in items]
    z = trial_design.get_independent_z(
        [(arm, float(value)) for arm, value in values if value is not None]
    )
    return None if z is None else -z


def _write_shadow_row(row: ShadowRow, trial: TrialCanary | None = None) -> int | None:
    """Rows landed (0 = dedupe key taken or ledger absent); None after a WARNed fault."""
    try:
        return _pg_write_trial_ledger_row(
            row.event,
            row.actor,
            row.payload,
            trial_key=None if trial is None else trial.key,
            agent=None if trial is None else trial.agent,
            learning_pattern_id=None if trial is None else trial.pattern_id,
            dedupe_key=row.dedupe_key,
        )
    except Exception as exc:  # noqa: BLE001 — a ledger write fault never fails the cycle
        _warn_shadow(
            f"{row.event} {row.dedupe_key} not written: {_describe_fault(exc)}",
            "the stage continues",
        )
        return None


def _warn_shadow(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.SHADOW, cause, scope)


class TrialCanary(NamedTuple):
    """An open live trial's canary source: its committed pre-registration row."""

    salt_id: int  # the pre-registration row's id
    agent: str
    key: str  # the live trial key
    pattern_id: int | None
    payload: dict
    recorded_at: datetime
    is_started: bool  # its <live trial key>:start row landed


def run_trial_stage() -> frozenset[str]:
    """Judge each open live trial's stored rows, then write its canary from its committed
    pre-registration; its decisions are the aa-invalidated void, the foreign-hash void and the
    unstarted void — no look-time outcome.

    - returns the trial keys it judged and left open — the only trials taking a look this cycle
      (run_shadow_stage); never in it: an unjudged trial, and one whose aa-invalidated,
      foreign-hash or unstarted void this stage wrote or was refused; empty when the stage is
      refused or its open trials or their A/A starts' invalidations are unread
    - no config.toml in the code tree declaring that tree as its [paths].root → refused before
      any ledger read: no row read or written, no canary file changed
    - open trial: a live pre-registration with no <live trial key>:decision row, read from the
      ledger → a pre-registration the push has not committed gets no canary
    - invalidated start: an open trial whose pre-registration's aa_start_id holds an
      aa-invalidation row (that start's rows size nothing) → its void decision naming the
      start, written ahead of every other judgment, its file removed whether or not the row
      lands, nothing more for it this stage — never judged, no look, no graduation
    - stored rows: each open trial's delivered rows in core.spawn_manifest judged by the ingest's
      own rule at every stage, before any void or canary write (_judge_stored_rows) → a row an
      ingest stored and left unjudged is judged by that cycle's stage; a foreign row → the
      trial's void, its file removed, nothing more for it this stage; a void the ledger refuses
      is not held — the next stage reads the row again
    - the stored rows or their salts unreadable → named WARN, nothing voided; an unjudged
      trial's canary is not written or renewed — a file in place runs to its lease unless its
      unstarted void, still written, removes it
    - core.spawn_manifest without the exposure columns → one WARN naming the migration, every
      open trial unjudged under that same rule until it is applied
    - text: exactly payload["canary"]["text"], salted with the pre-registration row id; a text
      whose sha256 is not the pre-registered text_sha256 → named WARN, no file
    - started trial (its :start row landed) → the file rewritten, its lease renewed
    - first write: the instant taken immediately before the file becomes visible, then one
      live-start row on <live trial key>:start carrying it and the hash; that row not landing →
      the file removed, named WARN, the next writing cycle retries
    - an unstarted trial's existing file (a kill between the write and its row) → unrecorded:
      removed under the same rule
    - unstarted at the pre-registration's recorded_at + the horizon it states → its unstarted
      void decision row, any file it holds removed, no write; no stated horizon → named WARN;
      checked for every open trial before any write → another trial's directory refusal never
      holds a void back
    - canary directory not a real one → named WARN, no further canary written this cycle
    - ledger fault: named WARN, never a failed cycle · --dry-run: the caller skips the stage
    """
    refusal = _get_install_refusal(_INSTALL_ROOT)
    if refusal is not None:
        _warn_trial(refusal, "no ledger read or write and no canary file change this cycle")
        return frozenset()
    open_trials = _get_open_trial_canaries()
    if open_trials is None:
        return frozenset()
    for trial in open_trials.invalidated:
        _void_invalidated_trial(trial)
    trials = open_trials.current
    judgment = _judge_stored_rows(trials)
    trials = [trial for trial in trials if trial.key not in judgment.voided]
    past_bound = _get_unstarted_past_bound(trials, judgment.unjudged)
    for trial in past_bound:
        _void_unstarted_trial(trial)
    unwritten = judgment.unjudged | {trial.key for trial in past_bound}
    judged = [trial for trial in trials if trial.key not in unwritten]
    _put_trial_canaries(judged)
    return frozenset(trial.key for trial in judged)


class OpenTrials(NamedTuple):
    current: list[TrialCanary]
    invalidated: list[TrialCanary]  # sized on an A/A start invalidated since → voided, unjudged


def _get_unstarted_past_bound(
    trials: list[TrialCanary], unjudged: frozenset[str]
) -> list[TrialCanary]:
    """The trials unstarted at or past their stated horizon (_is_unstarted_past_bound)."""
    return [
        trial
        for trial in trials
        if _is_unstarted_past_bound(trial, is_judged=trial.key not in unjudged)
    ]


def _get_open_trial_canaries() -> OpenTrials | None:
    """The open live trials, split on their A/A start's invalidation; None = unreadable, WARNed."""
    trials = _get_trial_canaries()
    if trials is None:
        return None
    return _get_split_open_trials(trials)


def _get_trial_canaries() -> list[TrialCanary] | None:
    """The open live trials as read; None after a WARN naming the unreadable read."""
    if not HAS_PG_LOOP_WRITE:
        _warn_trial(
            "open live trials unreadable: PG helper import failed", "no trial canary written"
        )
        return None
    try:
        return _read_trial_canaries()
    except Exception as exc:  # noqa: BLE001 — a ledger read fault never fails the cycle
        _warn_trial(
            f"open live trials unreadable: {_describe_fault(exc)}",
            "no trial canary written this cycle",
        )
        return None


def _get_split_open_trials(trials: list[TrialCanary]) -> OpenTrials | None:
    """`trials` split on their A/A start's invalidation; None when the invalidations are
    unreadable, WARNed."""
    invalidated = (
        _get_invalidated_trial_keys(STAGE_AREA.TRIAL, "no trial canary written this cycle")
        if trials
        else frozenset()
    )
    if invalidated is None:
        return None
    return OpenTrials(
        [trial for trial in trials if trial.key not in invalidated],
        [trial for trial in trials if trial.key in invalidated],
    )


def _read_trial_canaries() -> list[TrialCanary]:
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.CANARY_SQL, (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    return [TrialCanary(*row) for row in rows]


def _get_invalidated_trial_keys(area: str, scope: str) -> frozenset[str] | None:
    """_read_invalidated_trial_keys; None, with a WARN naming that read under `area`, when it
    faults."""
    try:
        return _read_invalidated_trial_keys()
    except Exception as exc:  # noqa: BLE001 — a read fault holds the stage, never the cycle
        _warn_stage(area, f"invalidated A/A starts unreadable: {_describe_fault(exc)}", scope)
        return None


def _read_invalidated_trial_keys() -> frozenset[str]:
    """The held live trials sized on an invalidated A/A start → their keys; raises on a fault."""
    event = TRIAL_LEDGER.EVENT
    params = (event.LIVE_PREREGISTRATION, event.AA_INVALIDATION, event.LIVE_PREREGISTRATION)
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.INVALIDATED_SQL, params)
        return frozenset(key for (key,) in cur.fetchall())


def _void_invalidated_trial(trial: TrialCanary) -> None:
    """Its void naming the invalidated A/A start; the file it holds removed whether or not the
    row lands — a void the ledger refuses is written by the next writing cycle."""
    start_id = trial.payload.get("aa_start_id")
    void = {
        "reason": LIVE_TRIAL.AA_INVALIDATED_REASON,
        "agent": trial.agent,
        "aa_start_id": start_id,
    }
    cause = f"trial {trial.key}: {trial.agent}'s A/A start {start_id} is invalidated"
    try:
        landed = _write_live_decision(trial.key, trial.agent, trial.pattern_id, {"void": void})
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        _warn_trial(
            f"{cause}, its void not recorded: {_describe_fault(exc)}",
            "no canary written; the next writing cycle retries",
        )
    else:
        _log_invalidated_void(trial, cause, landed)
    path = _get_canary_path(trial.agent)
    if path in _get_canary_files(STAGE_AREA.TRIAL):
        _delete_canaries([path], f"trial {trial.key} voided", STAGE_AREA.TRIAL)


def _log_invalidated_void(trial: TrialCanary, cause: str, landed: int) -> None:
    if landed == 1:
        _warn_trial(f"{cause} → voided", f"no look and no graduation ({trial.key}:decision)")
        return
    sys.stderr.write(
        f"[daemon-cycle] INFO: trial stage — {cause}: no void written ({_DECISION_UNLANDED})\n"
    )


class StageJudgment(NamedTuple):
    """One trial stage's verdict on its open trials' stored rows, by trial key."""

    voided: frozenset[str]  # a foreign row's void written or refused → out of this stage
    unjudged: frozenset[str]  # a read fault left its rows unjudged → no canary written or renewed


def _judge_stored_rows(trials: list[TrialCanary]) -> StageJudgment:
    """Each open trial's stored delivered rows under the ingest's own rule; never raises.

    - the mapping: this stage's open-trials read through the ingest's builder → per agent its
      latest trial; an earlier trial of that agent is judged with no row
    - no open trial → no statement
    - the stored rows unreadable → every open trial unjudged, a named WARN, nothing voided
    - core.spawn_manifest without the exposure columns → the same, its WARN naming the migration
    """
    if not trials:
        return StageJudgment(frozenset(), frozenset())
    # the ingest's rule reads binding.trials alone → the stage reads no roster and no A/A state
    binding = DeliveryBinding(
        DEFAULT_AGENTS_DIR, trials=_get_trial_bindings(map(_get_stage_binding, trials))
    )
    unjudged = StageJudgment(frozenset(), frozenset(trial.key for trial in trials))
    try:
        stored = _read_other_hash_rows(binding.trials)
    except ManifestExposureAbsent as exc:
        _warn_unjudged(str(exc), "until that migration is applied")
        return unjudged
    except Exception as exc:  # noqa: BLE001 — a read fault never fails the cycle
        _warn_unjudged(f"stored manifest rows unreadable: {_describe_fault(exc)}", "this cycle")
        return unjudged
    return _judge_other_hash_rows(stored, binding)


def _warn_unjudged(cause: str, span: str) -> None:
    """The one canary rule of every fault that leaves all open trials unjudged."""
    _warn_trial(
        cause,
        f"no open trial judged {span} — no canary written or renewed, a file in place left to "
        "its lease unless its unstarted void removes it",
    )


def _get_stage_binding(trial: TrialCanary) -> TrialBinding:
    """The open trial as the ingest's rule reads it: its canary hash when a text, its commit
    instant, no start instant — the stage files no row."""
    canary = trial.payload.get("canary") if isinstance(trial.payload, dict) else None
    text_sha256 = canary.get("text_sha256") if isinstance(canary, dict) else None
    return TrialBinding(
        trial.agent,
        trial.key,
        trial.pattern_id,
        text_sha256 if isinstance(text_sha256, str) else None,
        trial.recorded_at,
        None,
    )


def _judge_other_hash_rows(
    stored: list[StoredManifestRow], binding: DeliveryBinding
) -> StageJudgment:
    """One salt read over the returned rows; unreadable → each trial holding a row unjudged, a
    named WARN, nothing voided — a trial holding none is judged."""
    in_trial = [
        (item, trial)
        for item in stored
        if (trial := _get_row_trial(item.row, binding)) is not None
    ]
    salt_ids = frozenset(item.row.salt_id for item, _ in in_trial if item.row.salt_id is not None)
    try:
        salts = _read_salt_rows(salt_ids)
    except Exception as exc:  # noqa: BLE001 — a read fault never fails the cycle
        unjudged = frozenset(trial.key for _, trial in in_trial)
        _warn_trial(
            f"salt rows unreadable: {_describe_fault(exc)}",
            f"trial(s) {', '.join(sorted(unjudged))} not judged this cycle — no canary written "
            "or renewed for them, a file in place left to its lease unless its unstarted void "
            "removes it",
        )
        return StageJudgment(frozenset(), unjudged)
    return StageJudgment(_void_foreign_rows(in_trial, salts, binding), frozenset())


def _void_foreign_rows(
    in_trial: list[tuple[StoredManifestRow, TrialBinding]],
    salts: SaltRows,
    binding: DeliveryBinding,
) -> frozenset[str]:
    """Each trial's first foreign row in id order voids it → the trial keys voided."""
    voided: set[str] = set()
    for item, trial in in_trial:
        is_foreign = not _is_trial_hash(item.row, binding) and not _is_racing_row(item.row, salts)
        if is_foreign and trial.key not in voided:
            voided.add(trial.key)
            _void_stored_trial_row(item, trial)
    return frozenset(voided)


def _void_stored_trial_row(stored: StoredManifestRow, trial: TrialBinding) -> None:
    """The trial's foreign-hash void by its stored row, its file removed whether or not the row
    lands; a void the ledger refuses is not held — the next stage reads the row again."""
    row = stored.row
    void = TrialVoid(
        trial.key, trial.agent, trial.pattern_id, row.delivered_hash, stored.spool, row.line_offset
    )
    _write_trial_void(void, STAGE_AREA.TRIAL)
    _delete_canaries([_get_canary_path(trial.agent)], f"trial {trial.key} voided", STAGE_AREA.TRIAL)


def _put_trial_canaries(trials: list[TrialCanary]) -> None:
    for trial in trials:
        try:
            _put_trial_canary(trial)
        except CanaryDirUnsafe as exc:
            _warn_trial(str(exc), "no further trial canary written this cycle")
            return


def _put_trial_canary(trial: TrialCanary) -> None:
    """Raises CanaryDirUnsafe when the canary directory is not a real one."""
    text = _get_trial_canary_text(trial)
    if text is None:
        return
    # LLM-written text reaches real subagents only once the owner approved exactly this text,
    # on a pre-registration the daemon itself sealed; until then no file, any file in place removed
    refusal = get_trial_trust_refusal(trial)
    if refusal is not None:
        _warn_trial(
            f"trial {trial.key} ({trial.agent}): {refusal}",
            "no canary written; a file in place is removed",
        )
        path = _get_canary_path(trial.agent)
        if path in _get_canary_files(STAGE_AREA.TRIAL):
            _delete_canaries([path], f"trial {trial.key} not approved", STAGE_AREA.TRIAL)
        return
    if trial.is_started:
        _put_trial_file(trial, text, _get_utc_now())
        return
    path = _get_canary_path(trial.agent)
    if path in _get_canary_files(STAGE_AREA.TRIAL):
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s canary file has no start record",
            "removal attempted as unrecorded; a writing cycle after it is gone writes it again",
        )
        _delete_canaries([path], f"trial {trial.key} start not recorded", STAGE_AREA.TRIAL)
        return
    _create_trial_canary(trial, text, path)


def _is_unstarted_past_bound(trial: TrialCanary, *, is_judged: bool) -> bool:
    """Unstarted, and the cycle instant is at or past recorded_at + the horizon the
    pre-registration states; no readable horizon → named WARN, False — a daemon default is not
    the stated horizon. `is_judged` words that WARN's canary clause alone: the stage writes no
    canary for a trial whose stored rows it left unjudged."""
    if trial.is_started:
        return False
    horizon_days = trial.payload.get("horizon_days") if isinstance(trial.payload, dict) else None
    try:
        # a bool is an int · `not > 0` also refuses NaN · an unrepresentable bound overflows
        if isinstance(horizon_days, bool) or not horizon_days > 0:
            raise ValueError("not a positive day count")
        bound = trial.recorded_at + timedelta(days=horizon_days)
    except (TypeError, ValueError, OverflowError):
        unjudged = "no canary written or renewed — its stored rows are unjudged this cycle"
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s pre-registration states no horizon "
            f"({horizon_days!r})",
            f"no unstarted void; {'its canary write is attempted' if is_judged else unjudged}",
        )
        return False
    return _get_utc_now() >= bound


def _void_unstarted_trial(trial: TrialCanary) -> None:
    """Its unstarted void decision row; the file it holds removed whether or not the row lands."""
    payload = {"void": {"reason": LIVE_TRIAL.UNSTARTED_REASON, "agent": trial.agent}}
    try:
        landed = _write_live_decision(trial.key, trial.agent, trial.pattern_id, payload)
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s unstarted void not recorded: "
            f"{_describe_fault(exc)}",
            "no canary written; the next writing cycle retries",
        )
    else:
        _log_unstarted_void(trial, landed)
    path = _get_canary_path(trial.agent)
    if path in _get_canary_files(STAGE_AREA.TRIAL):
        _delete_canaries([path], f"trial {trial.key} unstarted", STAGE_AREA.TRIAL)


def _log_unstarted_void(trial: TrialCanary, landed: int) -> None:
    if landed == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: trial stage — trial {trial.key} voided: {trial.agent}'s "
            f"canary never started by its stated horizon ({trial.key}:decision)\n"
        )
        return
    sys.stderr.write(
        f"[daemon-cycle] INFO: trial stage — trial {trial.key}: no unstarted void written "
        f"({_DECISION_UNLANDED})\n"
    )


def _write_live_decision(
    trial_key: str, agent: str, pattern_id: int | None, payload: dict
) -> int:
    """The trial's one <live trial key>:decision row → rows landed (0 = already decided or the
    ledger absent); raises on a PG fault."""
    return _pg_write_trial_ledger_row(
        TRIAL_LEDGER.EVENT.LIVE_DECISION,
        TRIAL_LEDGER.ACTOR.LIVE,
        payload,
        trial_key=trial_key,
        agent=agent,
        learning_pattern_id=pattern_id,
        dedupe_key=f"{trial_key}:decision",
    )


def _create_trial_canary(trial: TrialCanary, text: str, path: Path) -> None:
    """First write: the file, then its start row; a row not landing removes the file."""
    started_at = _get_utc_now()  # no later than the file becomes visible
    if not _put_trial_file(trial, text, started_at):
        return
    fault = _write_trial_start(trial, started_at)
    if fault is None:
        sys.stderr.write(
            f"[daemon-cycle] INFO: trial stage — trial {trial.key} started: {trial.agent}'s "
            f"canary first written at {started_at.isoformat()}\n"
        )
        return
    _warn_trial(
        f"trial {trial.key}: {trial.agent}'s start record not written ({fault})",
        "removal attempted on its canary file; the next writing cycle retries",
    )
    _delete_canaries([path], f"trial {trial.key} start not recorded", STAGE_AREA.TRIAL)


def _get_trial_canary_text(trial: TrialCanary) -> str | None:
    """The pre-registered text when its sha256 is the pre-registered hash; else WARN, None."""
    canary = trial.payload.get("canary") if isinstance(trial.payload, dict) else None
    text = canary.get("text") if isinstance(canary, dict) else None
    if not isinstance(text, str):
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s pre-registration carries no canary text",
            "no canary file written",
        )
        return None
    expected = canary.get("text_sha256")
    # surrogatepass: a text no UTF-8 encodes hashes apart from every pre-registered hash
    actual = _get_foreign_text_sha256(text)
    if actual != expected:
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s canary text hashes to {actual}, not the "
            f"pre-registered {expected}",
            "no canary file written",
        )
        return None
    return text


def _put_trial_file(trial: TrialCanary, text: str, now: datetime) -> bool:
    """True when the file landed; an OSError WARNs. Raises CanaryDirUnsafe."""
    try:
        put_canary_file(trial.agent, trial.salt_id, text, now)
    except CanaryDirUnsafe:
        raise
    except OSError as exc:
        _warn_trial(
            f"trial {trial.key}: {trial.agent}'s canary not written: {_describe_fault(exc)}",
            "its previous file, if any, stands until its lease ends",
        )
        return False
    return True


def _write_trial_start(trial: TrialCanary, started_at: datetime) -> str | None:
    """None when the start row landed; otherwise why it did not."""
    payload = {
        "started_at": started_at.isoformat(),
        "text_sha256": trial.payload["canary"]["text_sha256"],
    }
    try:
        landed = _pg_write_trial_ledger_row(
            TRIAL_LEDGER.EVENT.LIVE_START,
            TRIAL_LEDGER.ACTOR.LIVE,
            payload,
            trial_key=trial.key,
            agent=trial.agent,
            learning_pattern_id=trial.pattern_id,
            dedupe_key=f"{trial.key}:start",
        )
    except Exception as exc:  # noqa: BLE001 — a fault is a record fault, never a failed cycle
        return _describe_fault(exc)
    return None if landed == 1 else f"{landed} rows landed"


# a once-only decision write's 0 return: the key taken by another decider, or the ledger absent
_DECISION_UNLANDED = "already decided or the ledger absent"
STAGE_AREA = SimpleNamespace(
    AA="A/A harness",
    TRIAL="trial stage",
    SHADOW="shadow stage",
    BINDING="manifest binding",
    GRADUATION="graduation",
)


def _warn_stage(area: str, cause: str, scope: str) -> None:
    sys.stderr.write(f"[daemon-cycle] WARN: {area} — {cause}; {scope}\n")


def _warn_trial(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.TRIAL, cause, scope)


_INSTALL_ROOT = Path(__file__).resolve().parent.parent

AA = SimpleNamespace(
    SQL=SimpleNamespace(
        # latest aa-start → its id, whether its aa-result or invalidation exists (either closes
        # it), the fingerprint and recorded_at
        # (window start) of the newest aa-start / aa-restart row since it, the start's frozen
        # duration, and that newest row's id (the window's arm salt)
        LATEST_START=(
            "SELECT s.id, EXISTS (SELECT 1 FROM core.autoagent_trial_ledger r "
            "WHERE (r.event = %(result)s AND r.dedupe_key = %(result_prefix)s::text || s.id::text) "
            "OR (r.event = %(invalidation)s "
            "AND r.dedupe_key = %(invalidation_prefix)s::text || s.id::text)), "
            "f.payload->'fingerprint', f.recorded_at, s.payload->'duration', f.id "
            "FROM core.autoagent_trial_ledger s CROSS JOIN LATERAL ("
            "SELECT id, payload, recorded_at FROM core.autoagent_trial_ledger "
            "WHERE event = ANY(%(fingerprinted)s) AND id >= s.id ORDER BY id DESC LIMIT 1) f "
            "WHERE s.event = %(start)s ORDER BY s.id DESC LIMIT 1"
        ),
        # whether an aa-start row carries the id → the cause its invalidation records, NULL = none
        INVALIDATION=(
            "SELECT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger "
            "WHERE event = %(start)s AND id = %(start_id)s), "
            "(SELECT payload->>'cause' FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s)"
        ),
        # roster outcomes in the window → (all, those carrying agent_id + session_id that join a spawn)
        JOIN_COVERAGE=(
            "SELECT count(*), count(*) FILTER (WHERE o.agent_id IS NOT NULL "
            "AND o.session_id IS NOT NULL AND EXISTS (SELECT 1 FROM core.spawn_manifest m "
            "WHERE m.agent_id = o.agent_id)) FROM core.outcomes o "
            "WHERE o.agent = ANY(%(agents)s) AND o.record_ts >= %(start)s AND o.record_ts < %(end)s"
        ),
        # given salt ids naming one of the events → id, event, agent, canary hash, decision row
        SALT_ROWS=(
            "SELECT s.id, s.event, s.agent, s.payload->'canary'->>'text_sha256', EXISTS ("
            "SELECT 1 FROM core.autoagent_trial_ledger d "
            "WHERE d.dedupe_key = s.trial_key || ':decision') "
            "FROM core.autoagent_trial_ledger s "
            "WHERE s.event = ANY(%(events)s) AND s.id = ANY(%(ids)s)"
        ),
        # MANIFEST spool closes recorded from the window start → (spool, lines read, lines without a row)
        SPOOL_CLOSES=(
            "SELECT subject, lines_read, lines_without_row FROM core.autoagent_loop_events "
            "WHERE eval_result = %(event)s AND event_ts >= %(start)s"
        ),
        # whether the window's extension row (keyed on its start and salt) exists
        EXTENSION=(
            "SELECT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s)"
        ),
        # the window days of the start's landed instrument verdict row; no row before it lands
        VERDICT_DAYS=(
            "SELECT (payload->>'window_days')::int FROM core.autoagent_trial_ledger "
            "WHERE event = %(event)s AND dedupe_key = %(dedupe_key)s"
        ),
    ),
    SPOOL_CLOSE_COUNTS_MIGRATION="20261010000000_add_loop_event_spool_close_counts",
    UNDEFINED_COLUMN_SQLSTATE="42703",
    MINIMUM_JOIN_PERCENT=95,
    # D2: a sample-ratio test on every agent from 200 spawns; delivery on 99% of treatment spawns
    BALANCE=SimpleNamespace(MINIMUM_SPAWNS=200, ALPHA=0.01),
    MINIMUM_DELIVERY_PERCENT=99,
    TOOL_USE_GUARDRAIL="tool_use",
    VERDICT=SimpleNamespace(
        PASS="pass", FAIL="fail", PENDING_ARMS="pending-arms", VOID="void"
    ),
    # frozen in the start row: 14 days; 28 when one of the five busiest agents has < 200 spawns
    DURATION={
        "days": 14,
        "extended_days": 28,
        "busiest_agents": 5,
        "minimum_spawns": 200,
    },
    # installed manifest entries a restart keys on: the code that writes or reads the A/A evidence,
    # bodies and each migration on a criterion table; live file bytes are never hashed. A closed
    # list, kept closed by autoagent/test/test_aa_scope_coverage.py
    SCOPE=SimpleNamespace(
        FILES=frozenset(
            {
                "hooks/inject-scope-rules.sh",
                "hooks/hook-utils.sh",
                "hooks/track-outcome.sh",
                "hooks/_outcome_signal.py",
                "hooks/_pg_learning_dualwrite.py",
                "scripts/_pg_dual_write_daemon.py",
                # evidence writers
                "hooks/agent-tracker.sh",
                "hooks/advisory-subagent-budget.sh",
                "hooks/_pg_dual_write.py",
                "hooks/_pg-write.py",
                "hooks/_pg_outcome_dualwrite.py",
                # what the evidence path sources, imports or runs
                "hooks/lib/pipe-drain.sh",
                "hooks/lib/code-based-grader.sh",
                "hooks/lib/review-flag-reasons.sh",
                "hooks/lib/scope-match.sh",
                "hooks/lib/style-ref-consts.sh",
                "hooks/lib/styleref-roster.sh",
                "hooks/lib/hook-utils.sh",
                "hooks/lib/worktree-lock.sh",
                "hooks/lib/style_ref_match.py",
                "hooks/_learning_log_limits.py",
                "hooks/_pg_connect.py",
                "hooks/ga_paths.py",
                "hooks/daemon_config.py",
                "hooks/claude_call_sandbox.py",
                "hooks/compliance_telemetry.py",
                "scripts/lib/atrium-config.sh",
                "scripts/lib/apply-lock.sh",
                "scripts/lib/path-guard.sh",
            }
        ),
        DIRS=("autoagent/", "agents/"),
        MIGRATION=re.compile(r"monitor/prisma/migrations/[^/]+/migration\.sql"),
        # the six tables the A/A criteria read
        TABLE_NAME=re.compile(
            r'\bcore"?\."?(?:spawn_manifest|agent_events|budget_overages|outcomes'
            r'|autoagent_loop_events|autoagent_trial_ledger)\b'
        ),
    ),
    # an install's rendered config names the code tree it was installed as
    INSTALL=SimpleNamespace(
        CONFIG="config.toml",
        SECTION="[paths]",
        ROOT_KEY=re.compile(r'\s*root\s*=\s*"?([^"#]*)'),
    ),
    RESTART_REASON=SimpleNamespace(
        CHANGED="fingerprint-changed", UNREADABLE="fingerprint-unreadable"
    ),
    REFUSAL=SimpleNamespace(
        MANIFEST_UNREADABLE="manifest-unreadable",
        ALREADY_OPEN="already-open",
        LEDGER_UNREADABLE="ledger-unreadable",
        LEDGER_UNWRITABLE="ledger-unwritable",
        UNKNOWN_START="unknown-start",
        CAUSE_MISSING="cause-missing",
        OPEN_UNCONFIRMED="open-unconfirmed",
    ),
)


# The per-agent canary files hooks/inject-scope-rules.sh reads at SubagentStart (set_canary_block).
CANARY = SimpleNamespace(
    # 2 daily intervals and a 4-hour start-time slack: one missed daily cycle keeps delivery; a file
    # left behind by a stopped daemon, or replayed from an earlier day, stops delivering within
    # 52 hours (under the hook's CANARY_MAX_LEASE_MINUTES bound)
    LEASE=timedelta(hours=52),
    # the A/A's pre-registered text: an empty canary, delivered as zero bytes
    AA_TEXT="",
    # = the hook's CANARY_FILE_MAX_BYTES: a larger file is refused, so never delivered
    FILE_MAX_BYTES=16384,
    # = the hook's CANARY_MAX_BYTES: a longer text is refused, so pre-registration refuses it too
    MAX_BYTES=1200,
    # hook_path_safe_key: every byte outside A-Za-z0-9_- dropped
    UNSAFE_KEY=re.compile(r"[^A-Za-z0-9_-]"),
    VOID_REASON="foreign-canary-hash",
    # path segments below the data root
    SEGMENTS=SimpleNamespace(
        # the hook's CANARY_DIR, each segment opened without following a symlink
        DIR=("learning", "canary"),
        # a void the ledger did not take, beside the daemon's other markers until a cycle records it
        # no .json suffix, as the other markers → outside the doctor's *.json cycle-report scan
        PENDING_VOID=("daemon-reports", ".aa-pending-void"),
    ),
)


class CanaryDirUnsafe(OSError):
    """A canary directory segment below the data root is a symlink or not a directory."""


class AaStateUnreadable(Exception):
    """The open-A/A state cannot be read this cycle."""


class AaFingerprintUnreadable(Exception):
    """The installed manifest cannot yield the A/A fingerprint → fails closed."""


class AaEvidenceUnreadable(Exception):
    """A source the A/A result needs is unavailable this cycle."""


# D1 break-even rule: the A/A's switch between injection (R1) and the switchback (R2)
INSTRUMENT = SimpleNamespace(
    METRIC_KEY=METRIC_BUDGET_OVERAGE,  # per spawn, tool_use half included — the binding version
    READING=SimpleNamespace(
        HOLDS="r1-holds", SWITCH="switch-to-r2", STRADDLE="straddle", UNDECIDED="undecided"
    ),
    VERDICT=SimpleNamespace(
        HOLDS="r1-holds", SWITCH="switch-to-r2", EXTEND="extend", RELAY="relay"
    ),
    BREAK_EVEN=SimpleNamespace(
        # a break-even at or below this cannot decide a trial at design effect 1 → excluded, named
        DECIDABLE=1.0,
        # the owner's D1 break-evens: a local {agent: number} file in the data root, never shipped
        REFERENCE_SEGMENTS=("learning", "instrument-reference.json"),
    ),
)


class AaStart(NamedTuple):
    id: int
    is_closed: bool
    fingerprint: dict[str, str] | None  # None = recorded while unreadable
    window_start: datetime  # recorded_at of the start or its newest restart
    duration: dict  # the rule frozen in the start payload
    salt_id: int  # id of the start or its newest restart — the window's arm salt


class AaWindow(NamedTuple):
    start: datetime
    end: datetime
    days: int


class AaSource(NamedTuple):
    """The cycle's non-database inputs to the result."""

    manifest_ingest: ManifestIngest | None
    agents_dir: Path


class AaEvidence(NamedTuple):
    window: AaWindow
    # roster stem → its spawns started in the window
    spawns: dict[str, list[SpawnFacts]]
    joins: tuple[int, int]  # (roster outcomes, joined ones)
    # spool → (lines read, lines without a row), NULL on a pre-column row; None = no count columns
    closes: dict[str, tuple[int | None, int | None]] | None
    is_decided: bool  # the start's instrument verdict row landed → read back, never decided again


class AaCriterion(NamedTuple):
    verdict: str
    detail: dict


class ToolUseReading(NamedTuple):
    """A look's tool_use band input over spawns with a recorded tool_use line."""

    shift: float  # mean tool uses, treatment − control
    sd: float  # pooled within-arm sample sd
    per_arm: int  # the smaller arm's count
    is_overage_primary: bool  # upward-only stop when True


class AaLook(NamedTuple):
    """One look of a trial fed the A/A: the primary metric's arms, each rate guardrail's, the tool_use reading."""

    arms: TrialArms
    guardrails: Mapping[str, TrialArms]
    tool_use: ToolUseReading | None = None  # None → no tool_use stop at this look


class ArmedSpawn(NamedTuple):
    spawn: SpawnFacts
    arm: int  # the daemon's recomputation, the analysis authority; 1 = treatment


class AaRestart(NamedTuple):
    reason: str
    fingerprint: dict[str, str] | None


class AaVoid(NamedTuple):
    """A detected void of one A/A — also the pending record kept while the ledger refuses it."""

    start_id: int
    agent: str
    text_sha256: str | None  # None = no text the daemon could read


def get_aa_fingerprint(root: Path) -> dict[str, str]:
    """The installed manifest's `.hashes` entries in the A/A scope: the evidence-path files,
    `autoagent/`, `agents/`, and each migration whose installed SQL names a criterion table.

    Raises AaFingerprintUnreadable on an unreadable or malformed manifest, an unreadable
    listed migration, or no scoped entry.
    """
    manifest = root / "manifest.json"
    try:
        hashes = json.loads(manifest.read_text(encoding="utf-8"))["hashes"]
        fingerprint = {
            path: digest for path, digest in hashes.items() if _is_aa_scoped(root, path)
        }
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise AaFingerprintUnreadable(f"{manifest}: {_describe_fault(exc)}") from exc
    if not fingerprint:
        raise AaFingerprintUnreadable(f"{manifest}: no entry in the A/A scope")
    return fingerprint


def _is_aa_scoped(root: Path, path: str) -> bool:
    if path in AA.SCOPE.FILES or path.startswith(AA.SCOPE.DIRS):
        return True
    if AA.SCOPE.MIGRATION.fullmatch(path) is None:
        return False
    # selection only: the installed SQL decides membership, its manifest hash is what is kept
    return (
        AA.SCOPE.TABLE_NAME.search((root / path).read_text(encoding="utf-8"))
        is not None
    )


def _read_latest_aa_start() -> AaStart | None:
    """The latest aa-start row → AaStart; None when no A/A was ever started. Raises on a PG fault."""
    params = {
        "start": TRIAL_LEDGER.EVENT.AA_START,
        "result": TRIAL_LEDGER.EVENT.AA_RESULT,
        "result_prefix": f"{TRIAL_LEDGER.EVENT.AA_RESULT}:",
        "invalidation": TRIAL_LEDGER.EVENT.AA_INVALIDATION,
        "invalidation_prefix": f"{TRIAL_LEDGER.EVENT.AA_INVALIDATION}:",
        "fingerprinted": [TRIAL_LEDGER.EVENT.AA_START, TRIAL_LEDGER.EVENT.AA_RESTART],
    }
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.LATEST_START, params)
        row = cur.fetchone()
    return None if row is None else AaStart(*row)


def start_aa(agents_dir: Path = DEFAULT_AGENTS_DIR) -> int:
    """--aa-start: open an A/A on the installed fingerprint and write each roster agent its
    canary → 0; refused with a named reason and nothing written → ExitCode.AA_START_REFUSED."""
    if not HAS_PG_LOOP_WRITE:
        return _refuse_aa_start(AA.REFUSAL.LEDGER_UNWRITABLE, "PG helper import failed")
    try:
        fingerprint = get_aa_fingerprint(_INSTALL_ROOT)
    except AaFingerprintUnreadable as exc:
        return _refuse_aa_start(AA.REFUSAL.MANIFEST_UNREADABLE, str(exc))
    try:
        latest = _read_latest_aa_start()
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_start(AA.REFUSAL.LEDGER_UNREADABLE, _describe_fault(exc))
    if latest is not None and not latest.is_closed:
        return _refuse_aa_start(
            AA.REFUSAL.ALREADY_OPEN, f"A/A {latest.id} has no aa-result"
        )
    refusal = _write_aa_start(fingerprint, previous=0 if latest is None else latest.id)
    if refusal is not None:
        return _refuse_aa_start(*refusal)
    _start_aa_canaries(_agent_roster(agents_dir))
    return 0


def _start_aa_canaries(roster: frozenset[str]) -> None:
    """The salt is read back from the ledger (the writer returns a landed count, not the id)."""
    try:
        latest = _read_latest_aa_start()
    except Exception as exc:  # noqa: BLE001 — the start row stands; renewal writes the files
        _warn_aa(
            f"canary files not written: start row unreadable: {_describe_fault(exc)}",
            "the next writing cycle writes them",
        )
        return
    if latest is not None and not latest.is_closed:
        _put_aa_canaries(latest, roster)


def _write_aa_start(fingerprint: dict[str, str], *, previous: int) -> tuple[str, str] | None:
    """Write the aa-start row → None; refused → (AA.REFUSAL reason, detail), nothing written."""
    # keyed on the start it follows → of two racing starts only one lands
    dedupe_key = f"{TRIAL_LEDGER.EVENT.AA_START}:after:{previous}"
    payload = {
        "fingerprint": fingerprint,
        "started_at": _get_utc_now().isoformat(),
        "duration": AA.DURATION,
    }
    try:
        landed = _pg_write_trial_ledger_row(
            TRIAL_LEDGER.EVENT.AA_START,
            TRIAL_LEDGER.ACTOR.AA,
            payload,
            dedupe_key=dedupe_key,
        )
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return AA.REFUSAL.LEDGER_UNWRITABLE, _describe_fault(exc)
    if landed != 1:
        return AA.REFUSAL.ALREADY_OPEN, f"start key {dedupe_key} taken by a concurrent start"
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A started ({dedupe_key}) on {len(fingerprint)} fingerprint "
        "entries; each writing cycle evaluates it until its aa-result\n"
    )
    return None


def _refuse_aa_start(reason: str, detail: str) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-start refused: {reason} — {detail}; nothing written\n"
    )
    return ExitCode.AA_START_REFUSED


def _start_first_aa(agents_dir: Path) -> None:
    """A writing cycle's start on a ledger holding no aa-start row, on start_aa's path. Refused →
    one WARN naming the AA.REFUSAL cause, nothing written — never an exit code or a raise."""
    try:
        fingerprint = get_aa_fingerprint(_INSTALL_ROOT)
    except AaFingerprintUnreadable as exc:
        refusal: tuple[str, str] | None = (AA.REFUSAL.MANIFEST_UNREADABLE, str(exc))
    else:
        refusal = _write_aa_start(fingerprint, previous=0)
    if refusal is None:
        _start_aa_canaries(_agent_roster(agents_dir))
        return
    reason, detail = refusal
    _warn_aa(f"A/A not started: {reason} — {detail}", "nothing written this cycle")


def invalidate_aa(start_id: int, cause: str, *, is_confirmed: bool = False) -> int:
    """--aa-invalidate: record one A/A start void-by-defect → 0, a repeat reporting the recorded
    cause; refused with a named reason and nothing written → ExitCode.AA_INVALIDATION_REFUSED.

    The record closes an open start, and its passed result's design effects size nothing. The open
    start carries the running A/A and its closure is irreversible (the ledger is append-only), so
    it needs is_confirmed — unconfirmed → ExitCode.AA_INVALIDATION_UNCONFIRMED; a closed start
    needs none. Readers honour the record only on installed code that carries them.
    Closing the open start removes every canary file but an open live trial's at once, as the
    cycle's closed-A/A step does; a closed start's invalidation removes none. Either way the next
    writing cycle voids every held live trial sized on the start, open or won with its row
    pending, and ends its bound row unadjudicated — irreversible too (once-only :decision key).
    """
    cause = cause.strip()
    if not cause:
        return _refuse_aa_invalidation(AA.REFUSAL.CAUSE_MISSING, "--cause names the defect")
    if not HAS_PG_LOOP_WRITE:
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNWRITABLE, "PG helper import failed")
    try:
        is_started, _ = _read_aa_invalidation(start_id)
        latest = _read_latest_aa_start()
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNREADABLE, _describe_fault(exc))
    if not is_started:
        return _refuse_aa_invalidation(AA.REFUSAL.UNKNOWN_START, f"no aa-start row {start_id}")
    # only the latest start can be open — the one _read_open_aa_start would return
    is_open = latest is not None and latest.id == start_id and not latest.is_closed
    if is_open and not is_confirmed:
        return _refuse_unconfirmed_aa_invalidation(start_id)
    return _write_aa_invalidation(start_id, cause, is_open=is_open)


def _refuse_unconfirmed_aa_invalidation(start_id: int) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-invalidate refused: {AA.REFUSAL.OPEN_UNCONFIRMED} — A/A {start_id} "
        "is the running A/A (its start reads as open), and invalidating it closes it "
        "irreversibly; rerun with --confirm-open-aa to close it; nothing written\n"
    )
    return ExitCode.AA_INVALIDATION_UNCONFIRMED


def _write_aa_invalidation(start_id: int, cause: str, *, is_open: bool) -> int:
    try:
        landed = _pg_write_trial_ledger_row(
            TRIAL_LEDGER.EVENT.AA_INVALIDATION,
            TRIAL_LEDGER.ACTOR.AA,
            {"start_id": start_id, "cause": cause},
            dedupe_key=_get_aa_invalidation_key(start_id),
        )
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNWRITABLE, _describe_fault(exc))
    if landed != 1:
        return _report_aa_invalidation(start_id)
    if is_open:
        # the hook delivers a file by its lease, not by ledger state → removed now, not next cycle
        _delete_aa_canaries("the A/A is invalidated")
    closure = "it was the open A/A, now closed irreversibly" if is_open else "it reads as closed"
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A {start_id} invalidated (cause: {cause!r}); {closure}, "
        "and its result sizes nothing\n"
    )
    return 0


def _report_aa_invalidation(start_id: int) -> int:
    """A write that landed nothing: the writer returns 0 for a taken key and for an absent table
    alike → the recorded invalidation read back → 0; none → refused."""
    try:
        _, recorded = _read_aa_invalidation(start_id)
    except Exception as exc:  # noqa: BLE001 — refused by name, never a traceback
        return _refuse_aa_invalidation(AA.REFUSAL.LEDGER_UNREADABLE, _describe_fault(exc))
    if recorded is None:
        return _refuse_aa_invalidation(
            AA.REFUSAL.LEDGER_UNWRITABLE, "the write landed no row and none reads back"
        )
    sys.stderr.write(
        f"[daemon-cycle] INFO: A/A {start_id} already invalidated (cause: {recorded!r}); "
        "nothing written\n"
    )
    return 0


def _read_aa_invalidation(start_id: int) -> tuple[bool, str | None]:
    """(an aa-start row carries the id, its invalidation's cause | None). Raises on a PG fault."""
    params = {
        "start": TRIAL_LEDGER.EVENT.AA_START,
        "start_id": start_id,
        "event": TRIAL_LEDGER.EVENT.AA_INVALIDATION,
        "dedupe_key": _get_aa_invalidation_key(start_id),
    }
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.INVALIDATION, params)
        is_started, cause = cur.fetchone()
    return bool(is_started), cause


def _get_aa_invalidation_key(start_id: int) -> str:
    return f"{TRIAL_LEDGER.EVENT.AA_INVALIDATION}:{start_id}"


def _refuse_aa_invalidation(reason: str, detail: str) -> int:
    sys.stderr.write(
        f"[daemon-cycle] --aa-invalidate refused: {reason} — {detail}; nothing written\n"
    )
    return ExitCode.AA_INVALIDATION_REFUSED


def run_aa_stage(
    cycle_date: str,
    *,
    manifest_ingest: ManifestIngest | None = None,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
) -> None:
    """Open the install's first A/A, or advance the open one a writing cycle, and keep the
    canary files in step with it.

    Canary files live under `${GA_DATA_ROOT:-$HOME/.glass-atrium}/data/learning/canary`.
    - No config.toml in the code tree declaring that tree as its [paths].root → refused before
      any ledger read: no row read or written, no canary file deleted or written.
    - No aa-start row on the ledger → one A/A is opened as --aa-start opens it: the aa-start
      row, then each roster agent's canary; a refused start WARNs and changes nothing. No other
      state opens one.
    - A closed A/A → every entry in the canary directory but an open live trial's is deleted.
    - Open A/A with a void an earlier ingest or sweep detected and the ledger did not take → that
      void is retried before anything else, and the stage ends: until it lands no canary is
      renewed and no result is decided, so the A/A cannot pass.
    - Open A/A, sweep first → an entry not named exactly as a roster agent's canary, or one the
      hook refuses unread, is deleted; any other roster file not confirmed to hold the A/A's text
      voids the A/A (every entry deleted) and ends the stage.
    - Then one aa-restart row per cycle date when the installed fingerprint moved or cannot be
      read, with every canary rewritten on the restart row's salt; otherwise each roster
      agent's canary lease is renewed, and once the window's duration has ended the result
      lands — the instrument verdict row, then one design-effect row per agent and row key,
      then the aa-result row — and every canary file but an open live trial's is deleted. A
      landed verdict is read back, never decided again.
    - A verdict straddling at the duration end writes the window's extension row instead, once
      per window; the A/A stays open and the result lands at the extended duration.
    - A/A state unreadable → no A/A is opened and no file is deleted or renewed; each runs to
      its lease. Open live trials unreadable at a deletion → none deleted.
    A ledger or evidence fault WARNs by name and never fails the cycle; the caller skips the
    stage in no-write mode (--dry-run).
    """
    refusal = _get_install_refusal(_INSTALL_ROOT)
    if refusal is not None:
        _warn_aa(refusal, "no ledger read or write and no canary file change this cycle")
        return
    try:
        latest = _read_aa_state()
    except AaStateUnreadable as exc:
        # canary files are left to their lease: an unread state deletes and renews nothing
        _warn_aa(f"open state unreadable: {exc}", "no A/A evaluation this cycle")
        return
    if latest is None:
        _start_first_aa(agents_dir)
    elif latest.is_closed:
        _delete_aa_canaries("no open A/A or trial")
    else:
        _advance_open_aa(latest, cycle_date, AaSource(manifest_ingest, agents_dir))


def _advance_open_aa(latest: AaStart, cycle_date: str, source: AaSource) -> None:
    """The open A/A's cycle: pending void, sweep, restart, else lease renewal and the result."""
    if _retry_pending_void(latest):
        return
    roster = _agent_roster(source.agents_dir)
    if _sweep_aa_canaries(latest, roster):
        return
    restart = _get_aa_restart(latest)
    if restart is not None:
        _write_aa_restart(latest.id, restart, cycle_date)
        _restart_aa_canaries(latest, roster)
        return  # the restart row starts a new window
    _put_aa_canaries(latest, roster)
    if _evaluate_aa(latest, source):
        _delete_aa_canaries("the A/A has its result")


def _delete_aa_canaries(reason: str) -> None:
    """Remove every canary file but an open live trial's — the trial stage owns that one. Open
    trials unreadable → WARN, none removed."""
    try:
        open_trials = _pg_read_open_trials()
    except Exception as exc:  # noqa: BLE001 — an unread trial state removes no file
        _warn_aa(
            f"open live trials unreadable: {_describe_fault(exc)}",
            "no canary file is removed; the next writing cycle retries",
        )
        return
    kept = {_get_canary_path(agent).name for agent in open_trials}
    _delete_canaries([path for path in _get_canary_files() if path.name not in kept], reason)


class InstallRefusedError(RuntimeError):
    """A writing run_cycle refused before any stage; message: _get_install_refusal's."""


def _get_install_refusal(root: Path) -> str | None:
    """None when root passes _is_install_tree; otherwise the refusal, naming only that check.

    Guards exactly four entries, each as its first check:
    - run_cycle when it writes (skip_loop_emit False): the whole cycle, reads included,
      by raising InstallRefusedError, which _main ends with
      ExitCode.CYCLE_INSTALL_REFUSED;
    - run_aa_stage, run_trial_stage and ingest_manifest_log, whose own checks cover a
      direct call.
    Not guarded: run_cycle in no-write mode (--dry-run, --skip-loop-emit), start_aa
    (--aa-start, the explicit command to open an A/A; a cycle opens its first one inside
    run_aa_stage, behind that entry's check), and a direct call to any other writing stage —
    run_shadow_stage among them.
    """
    if _is_install_tree(root):
        return None
    return (
        f"no {AA.INSTALL.CONFIG} in code tree {root} declares that tree as its "
        f"{AA.INSTALL.SECTION}.root"
    )


def _is_install_tree(root: Path) -> bool:
    """True when root is the install its own rendered config.toml declares as [paths].root.
    Compared by identity, so a symlinked path to the install matches."""
    declared = _get_config_root(root / AA.INSTALL.CONFIG)
    if declared is None or not Path(declared).is_absolute():
        return False
    try:
        return os.path.samefile(declared, root)
    except OSError:
        return False


def _get_config_root(config: Path) -> str | None:
    """[paths].root as scripts/lib/atrium-config.sh → atrium_toml_get reads it; None when the
    file or the key is absent or unreadable."""
    try:
        lines = config.read_text(encoding="utf-8").splitlines()
    except (OSError, ValueError):
        return None
    section = ""
    for line in lines:
        if line.lstrip().startswith("["):
            section = "".join(line.split())
        elif section == AA.INSTALL.SECTION:
            match = AA.INSTALL.ROOT_KEY.match(line)
            if match is not None:
                return match.group(1).strip()
    return None


def _read_aa_state() -> AaStart | None:
    """The latest A/A, open or closed; None when the ledger holds no aa-start row. Raises
    AaStateUnreadable on a ledger read fault."""
    if not HAS_PG_LOOP_WRITE:
        raise AaStateUnreadable("PG helper import failed")
    try:
        return _read_latest_aa_start()
    except Exception as exc:  # any read fault → the one state run_aa_stage WARNs on
        raise AaStateUnreadable(_describe_fault(exc)) from exc


def _read_open_aa_start() -> AaStart | None:
    """The open A/A; None when none is open. Raises AaStateUnreadable on a ledger read fault."""
    latest = _read_aa_state()
    return None if latest is None or latest.is_closed else latest


def put_canary_file(agent: str, salt: int, text: str, now: datetime) -> None:
    """Replace one agent's canary file whole — a temp file in its directory, then a rename — so a
    SubagentStart read sees the previous file or this one, never a partial one. Both land through a
    descriptor on the canary directory. Raises OSError — CanaryDirUnsafe when not a real one."""
    name = _get_canary_path(agent).name
    body = {
        "salt": salt,
        "text": text,
        "text_sha256": _get_text_sha256(text),
        "expires_at": int((now + CANARY.LEASE).timestamp()),
    }
    # sealed under its own name with the daemon key → a file another process wrote never verifies
    # (daemon_signing.verify_canary_file, the hook's check before delivery)
    body["mac"] = seal_canary_body(Path(name).stem, body)
    temp = f".{Path(name).stem}.{os.urandom(6).hex()}.tmp"
    with _open_canary_dir(should_create=True) as dir_fd:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(temp, flags, 0o600, dir_fd=dir_fd)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(body, handle)
            os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=dir_fd)
            raise


def seal_canary_body(agent_key: str, body: Mapping[str, object]) -> str:
    """The canary body's mac. Raises SigningKeyUnavailable (an OSError) when no key can be held,
    so no unsealed file is ever written."""
    if _DAEMON_SIGNING_IMPORT_EXC is not None:
        raise daemon_signing_unavailable()
    return daemon_signing.sign(
        daemon_signing.PURPOSE.CANARY_FILE, daemon_signing.get_canary_fields(agent_key, body)
    )


def daemon_signing_unavailable() -> OSError:
    return OSError(f"signing module unavailable: {_describe_fault(_DAEMON_SIGNING_IMPORT_EXC)}")


def _get_canary_dir() -> Path:
    """The hook's CANARY_DIR: `${GA_DATA_ROOT:-$HOME/.glass-atrium}/data/learning/canary`."""
    return ga_paths.get_data_root().joinpath(*CANARY.SEGMENTS.DIR)


@contextlib.contextmanager
def _open_canary_dir(*, should_create: bool = False) -> Iterator[int]:
    fd = _get_canary_dir_fd(should_create=should_create)
    try:
        yield fd
    finally:
        os.close(fd)


def _get_canary_dir_fd(*, should_create: bool) -> int:
    """An open descriptor on the canary directory — the data root as configured, each segment
    below it opened without following a symlink, so a planted link never redirects a listing,
    removal or write. Raises FileNotFoundError when absent and not created, CanaryDirUnsafe when a
    segment is a symlink or not a directory, OSError on any other fault."""
    root = ga_paths.get_data_root()
    if should_create:
        root.mkdir(parents=True, exist_ok=True)
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    for depth, segment in enumerate(CANARY.SEGMENTS.DIR, 1):
        try:
            child = _open_dir_segment(fd, segment, should_create=should_create)
        except OSError as exc:
            # macOS refuses a symlink opened O_DIRECTORY | O_NOFOLLOW with ENOTDIR, Linux with ELOOP
            if exc.errno not in (errno.ENOTDIR, errno.ELOOP):
                raise
            planted = root.joinpath(*CANARY.SEGMENTS.DIR[:depth])
            raise CanaryDirUnsafe(
                f"canary directory not a real directory: {planted} is a symlink or not a directory"
            ) from exc
        finally:
            os.close(fd)
        fd = child
    return fd


def _open_dir_segment(parent: int, segment: str, *, should_create: bool) -> int:
    if should_create:
        with contextlib.suppress(FileExistsError):
            os.mkdir(segment, dir_fd=parent)
    return os.open(segment, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)


def _get_canary_path(agent: str) -> Path:
    return _get_canary_dir() / f"{CANARY.UNSAFE_KEY.sub('', agent)}.json"


def _get_canary_files(area: str = STAGE_AREA.AA) -> list[Path]:
    """Every entry in the canary directory, any name or extension case — the hook decides delivery
    by an exact listed name, so the daemon lists by name too. Not listable, or not a real
    directory → WARN under `area`, the calling stage; none."""
    try:
        with _open_canary_dir() as dir_fd, os.scandir(dir_fd) as entries:
            # a real directory cannot be unlinked; a symlink to one can, and the hook refuses it
            names = sorted(
                entry.name for entry in entries if not entry.is_dir(follow_symlinks=False)
            )
    except FileNotFoundError:
        return []
    except CanaryDirUnsafe as exc:
        _warn_stage(area, str(exc), "no canary file is swept or removed")
        return []
    except OSError as exc:
        _warn_stage(
            area,
            f"canary directory not listed: {_describe_fault(exc)}",
            "no canary file is swept or removed; the next writing cycle retries",
        )
        return []
    canary_dir = _get_canary_dir()
    return [canary_dir / name for name in names]


def _get_text_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _put_aa_canaries(latest: AaStart, roster: frozenset[str]) -> None:
    """Rewrite each roster agent's canary from the daemon's own record: the window's salt, the
    A/A's empty text and a lease from now. A failed write WARNs; that agent keeps its old lease."""
    now = _get_utc_now()
    for agent in sorted(roster):
        try:
            put_canary_file(agent, latest.salt_id, CANARY.AA_TEXT, now)
        except CanaryDirUnsafe as exc:
            _warn_aa(str(exc), "no canary file is written this cycle")
            return
        except OSError as exc:
            _warn_aa(
                f"canary for {agent} not written: {_describe_fault(exc)}",
                "its previous file stands until its lease ends",
            )


def _restart_aa_canaries(previous: AaStart, roster: frozenset[str]) -> None:
    """Rewrite the canaries on the restart row's salt, read back as the window's newest row."""
    try:
        latest = _read_open_aa_start()
    except AaStateUnreadable as exc:
        _warn_aa(
            f"A/A {previous.id} canaries keep the previous salt: open state unreadable: {exc}",
            "the next writing cycle rewrites them",
        )
        return
    if latest is not None:
        _put_aa_canaries(latest, roster)


def _sweep_aa_canaries(latest: AaStart, roster: frozenset[str]) -> bool:
    """Check the canary directory against the open A/A before any rewrite. An entry not named
    exactly as a roster agent's canary, or one the hook refuses unread, is removed. Any other
    roster file the hook may deliver, so one not confirmed to hold the A/A's text voids the A/A —
    a parse the daemon's Python cannot finish included, since jq parses more — and every file is
    removed. True = voided."""
    # str equality on listed names = byte equality (fsdecode is reversible), never volume folding
    roster_names = {_get_canary_path(agent).name: agent for agent in roster}
    for path in _get_canary_files():
        agent = roster_names.get(path.name)
        if agent is None:
            _delete_canaries([path], "not an open A/A roster agent's exact canary name")
            continue
        raw = _read_canary_bytes(path)
        if raw is None:
            _delete_canaries([path], "unreadable as the hook's file contract")
            continue
        text = _get_canary_text(raw)
        if text != CANARY.AA_TEXT:
            _void_aa(latest, agent, _get_foreign_text_sha256(text))
            return True
    return False


def _read_canary_bytes(path: Path) -> bytes | None:
    """The file's bytes; None when the hook refuses it unread — a symlink, not a regular file,
    over its size bound, or no read. The open neither follows a symlink nor blocks on a FIFO, and
    a non-regular entry is never read."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return None
            raw = handle.read(CANARY.FILE_MAX_BYTES + 1)
    except OSError:
        return None
    return raw if len(raw) <= CANARY.FILE_MAX_BYTES else None


def _get_canary_text(raw: bytes) -> str | None:
    """The canary object's text field as the hook reads it — the bytes as UTF-8, never an encoding
    json guesses — or None. The hook's read drops NUL bytes, and no JSON parse admits a raw NUL, so
    a file the two could read apart (UTF-16 or UTF-32, NUL-bearing) yields None."""
    try:
        body = json.loads(raw.decode("utf-8"))
    # ValueError spans JSONDecodeError, UnicodeError and the int digit limit; RecursionError = depth
    except (ValueError, RecursionError):
        return None
    text = body.get("text") if isinstance(body, dict) else None
    return text if isinstance(text, str) else None


def _get_foreign_text_sha256(text: str | None) -> str | None:
    if text is None:
        return None
    # surrogatepass: a lone surrogate (JSON "\ud800") is foreign text, hashed not raised
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def _void_aa(latest: AaStart, agent: str, text_sha256: str | None) -> None:
    """Close the A/A with a void result, then remove every canary file. A void the ledger does not
    take stays pending: run_aa_stage retries it before any canary renewal, so the A/A cannot pass
    meanwhile. text_sha256 None = no text the daemon could read."""
    void = AaVoid(latest.id, agent, text_sha256)
    is_recorded = _write_aa_void(void)
    if is_recorded:
        _delete_pending_void()
    else:
        _put_pending_void(void)
    reason = "voided" if is_recorded else "void not recorded"
    _delete_canaries(_get_canary_files(), f"A/A {latest.id} {reason}")


def _write_aa_void(void: AaVoid) -> bool:
    """The void aa-result row → True when it landed; a void the ledger did not take WARNs."""
    label = void.text_sha256 or "(unreadable)"
    dedupe_key = f"{TRIAL_LEDGER.EVENT.AA_RESULT}:{void.start_id}"
    detail = {"reason": CANARY.VOID_REASON, "agent": void.agent, "text_sha256": void.text_sha256}
    payload = {"overall": AA.VERDICT.VOID, "void": detail}
    if _write_aa_row(TRIAL_LEDGER.EVENT.AA_RESULT, payload, dedupe_key) == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: A/A {void.start_id} voided — {void.agent}'s canary text "
            f"{label} is not the A/A's ({dedupe_key})\n"
        )
        return True
    _warn_aa(
        f"A/A {void.start_id} void not recorded: {void.agent}'s canary text {label} is not "
        "the A/A's",
        "it stays pending — no canary is renewed and no result lands until a cycle records it",
    )
    return False


def _retry_pending_void(latest: AaStart) -> bool:
    """A void an earlier ingest or sweep detected and the ledger did not take → retried, True: the
    stage ends there, so no canary is renewed and no result decided until it lands. A pending
    record that cannot be read holds the A/A the same way."""
    path = _get_pending_void_path()
    try:
        pending = _read_pending_void(path)
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        _warn_aa(
            f"A/A {latest.id} pending void {path} unreadable: {_describe_fault(exc)}",
            "no canary is renewed and no result lands while it stays unread",
        )
        _delete_canaries(_get_canary_files(), f"A/A {latest.id} void not recorded")
        return True
    if pending is None:
        return False
    if pending.start_id != latest.id:  # an A/A opens only after the previous one's result
        _delete_pending_void()
        return False
    _void_aa(latest, pending.agent, pending.text_sha256)
    return True


def _get_pending_void_path() -> Path:
    return ga_paths.get_data_root().joinpath(*CANARY.SEGMENTS.PENDING_VOID)


def _read_pending_void(path: Path) -> AaVoid | None:
    """None when no void is pending. Raises OSError, ValueError, TypeError or RecursionError (a
    body nested past the parser's depth limit) on a record not readable as one."""
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    pending = AaVoid(**record)
    if not (
        isinstance(pending.start_id, int)
        and isinstance(pending.agent, str)
        and isinstance(pending.text_sha256, (str, type(None)))
    ):
        raise TypeError(f"{path.name} is not an A/A void record")
    return pending


def _put_pending_void(void: AaVoid) -> None:
    """Written whole — a temp file, then a rename — so a later read sees the record or none."""
    path = _get_pending_void_path()
    temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp.write_text(json.dumps(void._asdict()), encoding="utf-8")
        temp.replace(path)
    except OSError as exc:
        _warn_aa(
            f"A/A {void.start_id} pending void not kept at {path}: {_describe_fault(exc)}",
            "no later cycle retries it",
        )


def _delete_pending_void() -> None:
    path = _get_pending_void_path()
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:
        _warn_aa(
            f"pending void {path} not removed: {_describe_fault(exc)}",
            "it is dropped once a newer A/A opens",
        )


class CanaryRemoval(NamedTuple):
    """Why an entry is removed, and the stage a removal fault is named under."""

    reason: str
    area: str


def _delete_canaries(paths: list[Path], reason: str, area: str = STAGE_AREA.AA) -> None:
    """Remove each canary entry by name through a descriptor on the canary directory; not a real
    directory → WARN, none removed. A fault is named under `area`, the calling stage."""
    if not paths:
        return
    try:
        with _open_canary_dir() as dir_fd:
            for path in paths:
                _delete_canary(dir_fd, path, CanaryRemoval(reason, area))
    except FileNotFoundError:
        return  # no canary directory → no entry to remove
    except CanaryDirUnsafe as exc:
        _warn_stage(area, str(exc), "no canary file is removed this cycle")
    except OSError as exc:
        _warn_stage(
            area,
            f"canary directory not opened: {_describe_fault(exc)}",
            "the next writing cycle retries",
        )


def _delete_canary(dir_fd: int, path: Path, removal: CanaryRemoval) -> None:
    try:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(path.name, dir_fd=dir_fd)
    except OSError as exc:
        _warn_stage(
            removal.area,
            f"canary {path} not removed: {_describe_fault(exc)}",
            "the next writing cycle retries",
        )
        return
    sys.stderr.write(f"[daemon-cycle] INFO: canary {path} removed — {removal.reason}\n")


def _get_aa_restart(latest: AaStart) -> AaRestart | None:
    try:
        fingerprint = get_aa_fingerprint(_INSTALL_ROOT)
    except AaFingerprintUnreadable as exc:
        _warn_aa(f"fingerprint unreadable: {exc}", f"A/A {latest.id} restarts")
        return AaRestart(AA.RESTART_REASON.UNREADABLE, None)
    if fingerprint == latest.fingerprint:
        return None
    return AaRestart(AA.RESTART_REASON.CHANGED, fingerprint)


def _write_aa_restart(start_id: int, restart: AaRestart, cycle_date: str) -> None:
    dedupe_key = f"{TRIAL_LEDGER.EVENT.AA_RESTART}:{start_id}:{cycle_date}"
    payload = {"start_id": start_id, **restart._asdict()}
    _write_aa_row(TRIAL_LEDGER.EVENT.AA_RESTART, payload, dedupe_key)


def _evaluate_aa(latest: AaStart, source: AaSource) -> bool:
    """Write the result once the window has ended → True when it landed; an evidence fault WARNs
    and waits for a later cycle."""
    now = _get_utc_now()
    try:
        evidence = _read_aa_evidence(latest, source, now)
    except Exception as exc:  # noqa: BLE001 — an evidence fault never fails the cycle
        _warn_aa(
            f"A/A {latest.id} evidence unreadable: {_describe_fault(exc)}",
            "no A/A evaluation this cycle",
        )
        return False
    return evidence is not None and _write_aa_result(latest, evidence, source, now)


def _read_aa_evidence(
    latest: AaStart, source: AaSource, now: datetime
) -> AaEvidence | None:
    """The ended window with its roster spawns and join counts; None while it runs. Raises on a fault."""
    if now < latest.window_start + timedelta(days=latest.duration["days"]):
        return None
    if not HAS_PG_PATTERN_READ or _TRIAL_DESIGN_IMPORT_EXC is not None:
        raise AaEvidenceUnreadable(
            "PG pattern reads or trial_design unavailable (import failed)"
        )
    is_extended = _read_aa_extension(latest)
    verdict_days = _read_aa_verdict_days(latest.id)
    roster = _agent_roster(source.agents_dir)
    names = _get_roster_names(roster)
    spawns = _read_aa_spawns(roster, names, latest.window_start, now)
    window = _get_aa_window(
        latest, roster, spawns, now, is_extended=is_extended, verdict_days=verdict_days
    )
    if window is None:
        return None
    in_window = {
        agent: [spawn for spawn in agent_spawns if spawn.started_at < window.end]
        for agent, agent_spawns in spawns.items()
    }
    return AaEvidence(
        window,
        in_window,
        _read_aa_join_counts(names, window),
        _read_aa_spool_closes(window.start),
        verdict_days is not None,
    )


def _read_aa_extension(latest: AaStart) -> bool:
    """Whether the window was extended at its duration end. Raises on a PG fault."""
    params = {
        "event": TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT,
        "dedupe_key": _get_aa_extension_key(latest),
    }
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.EXTENSION, params)
        (is_extended,) = cur.fetchone()
    return is_extended


def _read_aa_verdict_days(start_id: int) -> int | None:
    """The window days the start's instrument verdict landed at; None before it lands. Raises on a
    PG fault."""
    params = {
        "event": TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT,
        "dedupe_key": _get_aa_verdict_key(start_id),
    }
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.VERDICT_DAYS, params)
        row = cur.fetchone()
    return None if row is None else row[0]


def _get_aa_verdict_key(start_id: int) -> str:
    return f"{TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT}:{start_id}"


def _get_aa_extension_key(latest: AaStart) -> str:
    """Keyed on the window's salt: a restart opens a window that may extend again."""
    event = TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT
    return f"{event}:{latest.id}:{INSTRUMENT.VERDICT.EXTEND}:{latest.salt_id}"


def _get_roster_names(roster: frozenset[str]) -> list[str]:
    """Every name the roster read resolves to a stem: the stems and their bare or prefixed aliases."""
    prefix = ROSTER.STEM_PREFIX
    bare = {stem[len(prefix) :] for stem in roster if stem.startswith(prefix)}
    return sorted(roster | bare | {prefix + stem for stem in roster})


def _read_aa_spawns(
    roster: frozenset[str], names: list[str], start: datetime, now: datetime
) -> dict[str, list[SpawnFacts]]:
    """Each roster stem's spawns started in [start, now), MANIFEST aliases folded onto the stem."""
    _, spawns_by_type = _pg_read_spawn_facts(
        names, PairWindows(WindowStarts(start, start, start), now)
    )
    spawns: dict[str, list[SpawnFacts]] = defaultdict(list)
    for agent_type, agent_spawns in spawns_by_type.items():
        stem = (
            agent_type
            if agent_type in roster
            else _get_roster_alias(agent_type, roster)
        )
        if stem is not None:
            spawns[stem].extend(
                spawn for spawn in agent_spawns if spawn.started_at >= start
            )
    return spawns


def _get_aa_window(
    latest: AaStart,
    roster: frozenset[str],
    spawns: Mapping[str, list[SpawnFacts]],
    now: datetime,
    *,
    is_extended: bool,
    verdict_days: int | None,
) -> AaWindow | None:
    """The window at the days its landed verdict was decided at; before that, at its duration, or
    at the extended one when the window was extended on a straddle or one of the busiest agents
    was short of the minimum spawns when the duration ended; None while it runs."""
    days = (
        verdict_days
        if verdict_days is not None
        else _get_aa_days(latest, roster, spawns, is_extended=is_extended)
    )
    end = latest.window_start + timedelta(days=days)
    return AaWindow(latest.window_start, end, days) if now >= end else None


def _get_aa_days(
    latest: AaStart,
    roster: frozenset[str],
    spawns: Mapping[str, list[SpawnFacts]],
    *,
    is_extended: bool,
) -> int:
    rule = latest.duration
    cutoff = latest.window_start + timedelta(days=rule["days"])
    counts = sorted(
        (
            sum(spawn.started_at < cutoff for spawn in spawns.get(stem, ()))
            for stem in roster
        ),
        reverse=True,
    )[: rule["busiest_agents"]]
    # fewer roster agents than the rule counts → the missing ones are short too
    if (
        is_extended
        or len(counts) < rule["busiest_agents"]
        or min(counts) < rule["minimum_spawns"]
    ):
        return rule["extended_days"]
    return rule["days"]


def _read_aa_join_counts(names: list[str], window: AaWindow) -> tuple[int, int]:
    """(roster outcomes recorded in the window, those that join their spawn). Raises on a PG fault."""
    params = {"agents": names, "start": window.start, "end": window.end}
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.JOIN_COVERAGE, params)
        outcomes, joined = cur.fetchone()
    return outcomes, joined


def _read_aa_spool_closes(
    start: datetime,
) -> dict[str, tuple[int | None, int | None]] | None:
    """Spool → (lines read, lines without a row) per close recorded from start; None on a schema
    without the count columns. Raises on any other PG fault."""
    params = {"event": MANIFEST_SPOOL_CLOSED_EVAL_RESULT, "start": start}
    try:
        with _pg_connect() as conn, conn.cursor() as cur:
            cur.execute(AA.SQL.SPOOL_CLOSES, params)
            rows = cur.fetchall()
    except Exception as exc:
        if getattr(exc, "sqlstate", None) != AA.UNDEFINED_COLUMN_SQLSTATE:
            raise
        return None
    return {spool: (lines_read, lost) for spool, lines_read, lost in rows}


def _write_aa_result(
    latest: AaStart, evidence: AaEvidence, source: AaSource, now: datetime
) -> bool:
    """The instrument verdict row, then design-effect rows, then the aa-result row → True when
    the aa-result landed. An unreadable break-even history, a straddle that extends the window
    or a verdict or design-effect write fault defers the rows after it."""
    start_id = latest.id
    armed = get_aa_armed_spawns(evidence.spawns, latest.salt_id)
    effects, undefined = _get_aa_design_effects(armed, now, start_id)
    if not _write_aa_verdict_rows(
        latest, evidence.window, effects, now, is_decided=evidence.is_decided
    ):
        return False
    criteria = {
        "join_coverage": get_aa_join_criterion(*evidence.joins),
        "sink": _get_aa_sink_criterion(evidence.closes, source.manifest_ingest),
        **_get_aa_arm_criteria(armed, now),
        "design_effect": AaCriterion(
            AA.VERDICT.PASS if effects else AA.VERDICT.FAIL,
            {"written": sorted({agent for agent, _ in effects}), "undefined": undefined},
        ),
    }
    payload = _get_aa_result_payload(evidence.window, criteria)
    dedupe_key = f"{TRIAL_LEDGER.EVENT.AA_RESULT}:{start_id}"
    landed = _write_aa_row(TRIAL_LEDGER.EVENT.AA_RESULT, payload, dedupe_key)
    if landed is not None:
        sys.stderr.write(
            f"[daemon-cycle] INFO: A/A {start_id} result {payload['overall']} ({dedupe_key})\n"
        )
    return landed == 1


def _get_aa_result_payload(
    window: AaWindow, criteria: Mapping[str, AaCriterion]
) -> dict:
    return {
        "window": {
            "start": window.start.isoformat(),
            "end": window.end.isoformat(),
            "days": window.days,
        },
        "criteria": {
            name: {"verdict": criterion.verdict, **criterion.detail}
            for name, criterion in criteria.items()
        },
        "overall": get_aa_overall(criteria),
    }


def _get_aa_design_effects(
    armed: Mapping[str, Sequence[ArmedSpawn]], now: datetime, start_id: int
) -> tuple[dict[tuple[str, str], trial_design.ArmDesignEffect], list[str]]:
    """((agent, row key) → arm-difference reading, agents undefined on every key): one row key
    per metric definition (DESIGN_EFFECT_ROW_KEYS), emit failure's two split legs apart."""
    tool_budget = get_tool_budget(os.environ)
    effects: dict[tuple[str, str], trial_design.ArmDesignEffect] = {}
    undefined: list[str] = []
    for agent in sorted(armed):
        for metric_key, row_key in sorted(DESIGN_EFFECT_ROW_KEYS.items()):
            is_event = _get_aa_event_test(metric_key, tool_budget)
            reading = _get_arm_design_effect(
                armed[agent], is_event, now, seed=f"{start_id}:{agent}:{row_key}"
            )
            if reading is not None:
                effects[(agent, row_key)] = reading
        if not any(key[0] == agent for key in effects):
            undefined.append(agent)
    return effects, undefined


def _get_aa_event_test(metric_key: str, tool_budget: int) -> Callable[[SpawnFacts], bool]:
    """The A/A's event per metric key: budget_overage per spawn with the tool_use half, as the engine scores it."""
    if metric_key == METRIC_BUDGET_OVERAGE:
        return lambda spawn: is_task_overrun((spawn,), tool_budget)
    return lambda spawn: is_metric_event(spawn, metric_key)


def _is_aa_emit_failure(spawn: SpawnFacts) -> bool:
    """The engine's emit-failure harm-stop event: the pre-split union of both legs, so the A/A's
    criteria do not move with the split."""
    return is_metric_event(spawn, METRIC_EMIT_FAILURE) or is_metric_event(
        spawn, METRIC_NO_SUBAGENT_STOP
    )


def _get_arm_design_effect(
    items: Sequence[ArmedSpawn],
    is_event: Callable[[SpawnFacts], bool],
    now: datetime,
    *,
    seed: str,
) -> trial_design.ArmDesignEffect | None:
    """Arm-difference design effect over parent-session clusters; None when undefined.

    Settled spawns with a session only: a NULL session_id counts on no side, a pending spawn waits.
    """
    clusters: dict[str, list[tuple[int, float]]] = defaultdict(list)
    for item in items:
        spawn = item.spawn
        if spawn.session_id is not None and not is_pending(spawn, now):
            clusters[spawn.session_id].append((item.arm, float(is_event(spawn))))
    try:
        return trial_design.get_arm_design_effect_reading(list(clusters.values()), seed=seed)
    except ValueError:  # fewer than 2 sessions, an empty arm or no variance → no value
        return None


def _write_aa_design_effects(
    start_id: int, effects: Mapping[tuple[str, str], trial_design.ArmDesignEffect]
) -> bool:
    """One row per agent and row key (a taken key = written earlier); False after a WARNed fault."""
    event = TRIAL_LEDGER.EVENT.AA_ARM_DESIGN_EFFECT
    is_complete = True
    for (agent, row_key), reading in effects.items():
        landed = _write_aa_row(
            event,
            {"metric_key": row_key, **reading._asdict()},
            f"{event}:{start_id}:{agent}:{row_key}",
            agent=agent,
        )
        is_complete = is_complete and landed is not None
    if not is_complete:
        _warn_aa(
            f"A/A {start_id} design effects incomplete",
            "aa-result deferred to a later cycle",
        )
    return is_complete


def _write_aa_verdict_rows(
    latest: AaStart,
    window: AaWindow,
    effects: Mapping[tuple[str, str], trial_design.ArmDesignEffect],
    now: datetime,
    *,
    is_decided: bool,
) -> bool:
    """The verdict row lands first of the start-keyed rows, then the design-effect rows; a straddle
    the window may still extend writes the extension row alone. A landed verdict is never decided
    again: a later now could straddle and extend a window already decided. False when the A/A
    stays open or after a WARNed fault."""
    if not is_decided:
        payload = _get_instrument_verdict_payload(latest, window, effects, now)
        if payload is None:
            return False
        if payload["verdict"] == INSTRUMENT.VERDICT.EXTEND:
            _write_aa_extension(latest, payload)
            return False
        if not _write_instrument_verdict(latest.id, payload):
            return False
    return _write_aa_design_effects(latest.id, effects)


def _get_instrument_verdict_payload(
    latest: AaStart,
    window: AaWindow,
    effects: Mapping[tuple[str, str], trial_design.ArmDesignEffect],
    now: datetime,
) -> dict | None:
    """The D1 verdict row's payload on INSTRUMENT.METRIC_KEY; None after a WARNed break-even
    history fault, the result deferred."""
    instrument_row_key = DESIGN_EFFECT_ROW_KEYS[INSTRUMENT.METRIC_KEY]
    readings = {
        agent: reading
        for (agent, row_key), reading in effects.items()
        if row_key == instrument_row_key
    }
    try:
        recomputed = _read_recomputed_break_evens(sorted(readings), now)
    except Exception as exc:  # noqa: BLE001 — any read fault is an outage → the verdict waits
        _warn_aa(
            f"A/A {latest.id} break-even history unreadable: {_describe_fault(exc)}",
            "aa-result deferred to a later cycle",
        )
        return None
    reference = _read_reference_break_evens()
    positions = {
        "recomputed": get_instrument_reading(readings, recomputed),
        "reference": None if reference is None else get_instrument_reading(readings, reference),
    }
    return {
        "start_id": latest.id,
        "metric_key": INSTRUMENT.METRIC_KEY,
        "window_days": window.days,
        "readings": positions,
        "excluded": {
            "recomputed": get_excluded_agents(readings, recomputed),
            "reference": None if reference is None else get_excluded_agents(readings, reference),
        },
        "verdict": get_instrument_verdict(
            positions["recomputed"],
            positions["reference"],
            window_days=window.days,
            extended_days=latest.duration["extended_days"],
        ),
        "agents": {
            agent: {
                **reading._asdict(),
                "break_even": {
                    "recomputed": recomputed.get(agent),
                    "reference": None if reference is None else reference.get(agent),
                },
            }
            for agent, reading in readings.items()
        },
    }


def _read_reference_break_evens() -> dict[str, float] | None:
    """agent → the owner's D1 break-even from this install's local file; None when the file is
    absent (INFO) or unreadable / not an agent → number object (WARN) → no reference reading."""
    path = ga_paths.get_data_root().joinpath(*INSTRUMENT.BREAK_EVEN.REFERENCE_SEGMENTS)
    scope = "verdict on the recomputed break-even alone"
    try:
        body = json.loads(path.read_bytes().decode("utf-8"))
    except FileNotFoundError:
        sys.stderr.write(
            f"[daemon-cycle] INFO: A/A instrument reference absent at {path}; {scope}\n"
        )
        return None
    # ValueError spans JSONDecodeError, UnicodeError and the int digit limit; RecursionError = depth
    except (OSError, ValueError, RecursionError) as exc:
        _warn_aa(f"instrument reference unreadable at {path}: {_describe_fault(exc)}", scope)
        return None
    if not _is_break_even_map(body):
        _warn_aa(f"instrument reference at {path} is not an agent → number object", scope)
        return None
    return {agent: float(value) for agent, value in body.items()}


def _is_break_even_map(body: object) -> bool:
    try:
        return isinstance(body, dict) and all(
            isinstance(agent, str)
            and isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
            for agent, value in body.items()
        )
    except OverflowError:  # an int past the float range → malformed, not a cycle fault
        return False


def _write_aa_extension(latest: AaStart, payload: dict) -> None:
    """Durable, so later cycles read the extension instead of recomputing the verdict at a later
    now, where it could flip and close the window early. A write fault WARNs; the next cycle retries."""
    dedupe_key = _get_aa_extension_key(latest)
    landed = _write_aa_row(TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT, payload, dedupe_key)
    if landed is not None:
        sys.stderr.write(
            f"[daemon-cycle] INFO: A/A {latest.id} straddles at {payload['window_days']} days;"
            f" window extended to {latest.duration['extended_days']} ({dedupe_key})\n"
        )


def _write_instrument_verdict(start_id: int, payload: dict) -> bool:
    """The D1 verdict row (a taken key = written earlier); False after a WARNed fault, the result
    deferred."""
    event = TRIAL_LEDGER.EVENT.AA_INSTRUMENT_VERDICT
    if _write_aa_row(event, payload, _get_aa_verdict_key(start_id)) is None:
        _warn_aa(
            f"A/A {start_id} instrument verdict not written",
            "aa-result deferred to a later cycle",
        )
        return False
    return True


def _read_recomputed_break_evens(agents: list[str], now: datetime) -> dict[str, float]:
    """agent → the design effect at which the shipped power check's projection meets its bound.

    The power check's own inputs at now, at design effect 1: projected units over required units.
    No entry when the history is insufficient or the rate has no finite size. Raises on a PG fault.
    """
    if not agents:
        return {}
    windows = get_pair_windows(now)
    inputs = PowerInputs(
        *_pg_read_spawn_facts(agents, windows),
        dict.fromkeys(((agent, INSTRUMENT.METRIC_KEY) for agent in agents), 1.0),
        frozenset(),
        {},
    )
    break_evens: dict[str, float] = {}
    for agent in agents:
        key = (agent, INSTRUMENT.METRIC_KEY)
        floor = get_floor_verdict(
            inputs.spawns.get(agent, []), key[1], windows, inputs.provenance_start, windows.end
        )
        check = get_power_check(PowerSubject(key, floor), inputs, windows)
        required = check.units.required
        if check.verdict != POWER.VERDICT.INSUFFICIENT_HISTORY and required is not None:
            break_evens[agent] = check.units.projected / required
    return break_evens


def get_instrument_reading(
    readings: Mapping[str, trial_design.ArmDesignEffect], break_evens: Mapping[str, float]
) -> str:
    """D1 break-even rule over the agents with an interval and a break-even above 1.

    One whole interval below its break-even → R1 holds; every interval at or above → switch to R2;
    otherwise a straddle; no such agent → undecided. A break-even at or below 1 cannot decide a
    trial at design effect 1, so its agent is left out (get_excluded_agents).
    """
    agents = [
        agent
        for agent in _get_instrument_agents(readings, break_evens)
        if break_evens[agent] > INSTRUMENT.BREAK_EVEN.DECIDABLE
    ]
    if not agents:
        return INSTRUMENT.READING.UNDECIDED
    if any(readings[agent].upper < break_evens[agent] for agent in agents):
        return INSTRUMENT.READING.HOLDS
    if all(readings[agent].lower >= break_evens[agent] for agent in agents):
        return INSTRUMENT.READING.SWITCH
    return INSTRUMENT.READING.STRADDLE


def get_excluded_agents(
    readings: Mapping[str, trial_design.ArmDesignEffect], break_evens: Mapping[str, float]
) -> list[str]:
    """The agents with an interval whose break-even is at or below 1 — left out of the reading."""
    return [
        agent
        for agent in _get_instrument_agents(readings, break_evens)
        if break_evens[agent] <= INSTRUMENT.BREAK_EVEN.DECIDABLE
    ]


def _get_instrument_agents(
    readings: Mapping[str, trial_design.ArmDesignEffect], break_evens: Mapping[str, float]
) -> list[str]:
    return [
        agent
        for agent in sorted(readings)
        if agent in break_evens and readings[agent].lower is not None
    ]


def get_instrument_verdict(
    recomputed: str, reference: str | None, *, window_days: int, extended_days: int
) -> str:
    """The D1 verdict: the readings on both break-evens agree → that reading, a straddle extending
    once; disagreeing readings, a straddle after the extension or nothing decidable → owner relay.
    reference None = no owner file on this install → the recomputed reading decides alone."""
    if reference is not None and recomputed != reference:
        return INSTRUMENT.VERDICT.RELAY
    if recomputed in (INSTRUMENT.READING.HOLDS, INSTRUMENT.READING.SWITCH):
        return recomputed
    if recomputed == INSTRUMENT.READING.STRADDLE and window_days < extended_days:
        return INSTRUMENT.VERDICT.EXTEND
    return INSTRUMENT.VERDICT.RELAY


def _get_aa_arm_criteria(
    armed: Mapping[str, Sequence[ArmedSpawn]], now: datetime
) -> dict[str, AaCriterion]:
    looks = get_aa_looks(armed, now, tool_budget=get_tool_budget(os.environ))
    return {
        "balance": get_aa_balance_criterion(armed),
        "delivery": get_aa_delivery_criterion(armed),
        "engine": get_aa_engine_criterion(looks),
    }


def get_spawn_arm(salt_id: int | str, agent_id: str) -> int:
    """sha256 over the salt — a trial's decimal row id, or a re-draw's namespaced text — then
    the MANIFEST agent_id (the hook's `printf '%s%s'` bytes), mod 2."""
    digest = hashlib.sha256(f"{salt_id}{agent_id}".encode("utf-8")).hexdigest()
    return int(digest, 16) % 2


def get_aa_armed_spawns(
    spawns: Mapping[str, Sequence[SpawnFacts]], salt_id: int
) -> dict[str, list[ArmedSpawn]]:
    """Each agent's spawns under the recomputed arm, whatever the hook recorded; `unknown` ids excluded."""
    return {
        agent: [
            ArmedSpawn(spawn, get_spawn_arm(salt_id, spawn.agent_id))
            for spawn in agent_spawns
            if spawn.agent_id is not None
        ]
        for agent, agent_spawns in spawns.items()
    }


def get_aa_balance_criterion(armed: Mapping[str, Sequence[ArmedSpawn]]) -> AaCriterion:
    """Balance: every agent from BALANCE.MINIMUM_SPAWNS spawns keeps a sample-ratio p of at least
    BALANCE.ALPHA against a 1:1 split; no agent that large fails."""
    tested: dict[str, dict] = {}
    for agent in sorted(armed):
        treatment = sum(item.arm for item in armed[agent])
        control = len(armed[agent]) - treatment
        if control + treatment >= AA.BALANCE.MINIMUM_SPAWNS:
            p_value = _get_sample_ratio_p(control, treatment)
            tested[agent] = {"control": control, "treatment": treatment, "p": p_value}
    failed = [agent for agent, split in tested.items() if split["p"] < AA.BALANCE.ALPHA]
    return AaCriterion(
        AA.VERDICT.PASS if tested and not failed else AA.VERDICT.FAIL,
        {
            "tested": tested,
            "failed": failed,
            "untested": sorted(set(armed) - set(tested)),
        },
    )


def _get_sample_ratio_p(control: int, treatment: int) -> float:
    """Two-sided p of a 1:1 split: chi-square goodness of fit, 1 df, no continuity correction."""
    z = abs(treatment - control) / math.sqrt(control + treatment)
    return 2 * (1 - statistics.NormalDist().cdf(z))


def get_aa_delivery_criterion(armed: Mapping[str, Sequence[ArmedSpawn]]) -> AaCriterion:
    """Delivery: at least MINIMUM_DELIVERY_PERCENT of the treatment spawns had every activation
    delivered with one and the same hash, and no control spawn had any activation marked
    delivered, hash or not; no treatment spawn fails. Hook arms that differ from the recomputed arm are recorded per agent
    and decide nothing."""
    items = [item for agent_items in armed.values() for item in agent_items]
    treatment = [item for item in items if item.arm == 1]
    delivered = sum(item.spawn.is_delivered is True for item in treatment)
    # any activation, not every one: this count is the only check on control contamination
    control_delivered = sum(
        item.spawn.is_any_delivered is True for item in items if item.arm == 0
    )
    is_met = (
        bool(treatment)
        and delivered * 100 >= len(treatment) * AA.MINIMUM_DELIVERY_PERCENT
        and control_delivered == 0
    )
    return AaCriterion(
        AA.VERDICT.PASS if is_met else AA.VERDICT.FAIL,
        {
            "treatment": len(treatment),
            "delivered": delivered,
            "control_delivered": control_delivered,
            "arm_mismatches": _get_arm_mismatches(armed),
        },
    )


def _get_arm_mismatches(armed: Mapping[str, Sequence[ArmedSpawn]]) -> dict[str, int]:
    """agent → spawns whose hook-recorded arm differs from the recomputed one; no hook arm is no mismatch."""
    counts = {
        agent: sum(
            item.spawn.arm is not None and item.spawn.arm != item.arm for item in items
        )
        for agent, items in sorted(armed.items())
    }
    return {agent: count for agent, count in counts.items() if count}


def get_aa_looks(
    armed: Mapping[str, Sequence[ArmedSpawn]], now: datetime, *, tool_budget: int
) -> list[AaLook]:
    """The roster's settled spawns fed the engine as one trial, a look at each LOOK_FRACTIONS share
    in start order; primary = budget_overage per spawn, tool_use half included."""
    settled = sorted(
        (
            item
            for items in armed.values()
            for item in items
            if not is_pending(item.spawn, now)
        ),
        key=lambda item: (item.spawn.started_at, item.spawn.agent_id),
    )
    if not settled:
        return []
    return [
        _get_aa_look(settled[: math.ceil(fraction * len(settled))], tool_budget)
        for fraction in trial_design.LOOK_FRACTIONS
    ]


def _get_aa_look(items: Sequence[ArmedSpawn], tool_budget: int) -> AaLook:
    return AaLook(
        _get_aa_arms(items, _get_aa_event_test(METRIC_BUDGET_OVERAGE, tool_budget)),
        {METRIC_EMIT_FAILURE: _get_aa_arms(items, _is_aa_emit_failure)},
        get_tool_use_reading(items, is_overage_primary=True),
    )


def _get_aa_arms(
    items: Sequence[ArmedSpawn], is_event: Callable[[SpawnFacts], bool]
) -> TrialArms:
    control, treatment = (
        ArmCount(
            sum(is_event(item.spawn) for item in items if item.arm == arm),
            sum(item.arm == arm for item in items),
        )
        for arm in (0, 1)
    )
    return TrialArms(control, treatment)


def get_tool_use_reading(
    items: Sequence[ArmedSpawn], *, is_overage_primary: bool
) -> ToolUseReading | None:
    """Mean shift and pooled sd over spawns with a recorded tool_use line; None below two per arm."""
    control, treatment = (
        [
            item.spawn.tool_use_actual
            for item in items
            if item.arm == arm and item.spawn.tool_use_actual is not None
        ]
        for arm in (0, 1)
    )
    if min(len(control), len(treatment)) < 2:
        return None
    pooled_variance = (
        (len(control) - 1) * statistics.variance(control)
        + (len(treatment) - 1) * statistics.variance(treatment)
    ) / (len(control) + len(treatment) - 2)
    return ToolUseReading(
        statistics.fmean(treatment) - statistics.fmean(control),
        math.sqrt(pooled_variance),
        min(len(control), len(treatment)),
        is_overage_primary,
    )


def get_aa_join_criterion(outcomes: int, joined: int) -> AaCriterion:
    """Join coverage: at least MINIMUM_JOIN_PERCENT of the window's roster outcomes joined; none fails."""
    is_covered = outcomes > 0 and joined * 100 >= outcomes * AA.MINIMUM_JOIN_PERCENT
    return AaCriterion(
        AA.VERDICT.PASS if is_covered else AA.VERDICT.FAIL,
        {"outcomes": outcomes, "joined": joined},
    )


def _get_aa_sink_criterion(
    closes: dict[str, tuple[int | None, int | None]] | None,
    manifest_ingest: ManifestIngest | None,
) -> AaCriterion:
    """Sink: every MANIFEST spool closed since the window start kept a row per line read.

    The close rows plus this cycle's ingest, each spool once; a close without its counts fails it
    by name, and a schema without the count columns fails it with a named WARN.
    """
    if closes is None:
        _warn_aa(
            "sink: core.autoagent_loop_events has no lines_read / lines_without_row "
            f"(apply migration {AA.SPOOL_CLOSE_COUNTS_MIGRATION})",
            "the sink criterion fails",
        )
        return AaCriterion(AA.VERDICT.FAIL, {"count_columns_absent": True})
    counts = dict(closes)
    if manifest_ingest is not None:  # this cycle's own rows are among closes → keyed once by spool
        counts.update(
            (close.spool, (close.lines_read, _get_lines_without_row(close)))
            for close in manifest_ingest.closed
        )
    uncounted = sorted(
        spool for spool, (read, lost) in counts.items() if read is None or lost is None
    )
    lost = sum(lost for read, lost in counts.values() if read is not None and lost is not None)
    return AaCriterion(
        AA.VERDICT.PASS if lost == 0 and not uncounted else AA.VERDICT.FAIL,
        {"spools": len(counts), "lines_lost": lost, "uncounted_closes": uncounted},
    )


def get_aa_engine_criterion(
    looks: Sequence[AaLook] | None, *, design_effect: float = 1.0
) -> AaCriterion:
    """The engine fed the A/A as a trial: fails on a win or a harm stop; pending-arms without looks.

    Win: a look's pooled z at or above its boundary. Harm stop: a rate guardrail whose
    treatment rate reaches its minimum detectable fold rise over control, or a tool_use
    reading whose shift reaches its minimum detectable shift (trial_design).
    """
    if not looks:
        return AaCriterion(AA.VERDICT.PENDING_ARMS, {"looks": 0})
    boundaries = trial_design.get_boundaries()
    wins = [
        number
        for number, (look, boundary) in enumerate(zip(looks, boundaries), start=1)
        if (z := _get_pooled_z(look.arms)) is not None and z >= boundary
    ]
    harms = sorted(
        {
            name
            for look in looks
            for name, arms in look.guardrails.items()
            if _is_harm_stop(arms, design_effect)
        }
        | {
            AA.TOOL_USE_GUARDRAIL
            for look in looks
            if _is_tool_use_harm_stop(look.tool_use, design_effect)
        }
    )
    return AaCriterion(
        AA.VERDICT.FAIL if wins or harms else AA.VERDICT.PASS,
        {"looks": len(looks), "win_looks": wins, "harm_stops": harms},
    )


def _is_harm_stop(arms: TrialArms, design_effect: float) -> bool:
    control, treatment = arms
    per_arm = min(control.units, treatment.units)
    if per_arm < 1:
        return False
    base_rate = control.events / control.units
    try:
        fold = trial_design.get_rate_harm(
            base_rate, per_arm, design_effect=design_effect
        )
    except ValueError:  # a control rate of 0 or 1 has no fold rise
        return False
    return treatment.events / treatment.units >= fold * base_rate


def _is_tool_use_harm_stop(
    reading: ToolUseReading | None, design_effect: float
) -> bool:
    """Overage-primary: shift ≥ harm, upward only; two-sided: |shift| ≥ harm."""
    if reading is None:
        return False
    try:
        harm = trial_design.get_tool_use_harm(
            reading.sd,
            reading.per_arm,
            is_overage_primary=reading.is_overage_primary,
            design_effect=design_effect,
        )
    except ValueError:  # a zero sd has no harm value, as a rate of 0 or 1 has none
        return False
    shift = reading.shift if reading.is_overage_primary else abs(reading.shift)
    return shift >= harm


def get_aa_overall(criteria: Mapping[str, AaCriterion]) -> str:
    """Pass only when every criterion passes; a failure outranks pending arms."""
    verdicts = {criterion.verdict for criterion in criteria.values()}
    if AA.VERDICT.FAIL in verdicts:
        return AA.VERDICT.FAIL
    if AA.VERDICT.PENDING_ARMS in verdicts:
        return AA.VERDICT.PENDING_ARMS
    return AA.VERDICT.PASS


def _write_aa_row(
    event: str, payload: dict, dedupe_key: str, *, agent: str | None = None
) -> int | None:
    """Rows landed (0 = key taken or ledger absent); None after a WARNed fault."""
    try:
        return _pg_write_trial_ledger_row(
            event, TRIAL_LEDGER.ACTOR.AA, payload, agent=agent, dedupe_key=dedupe_key
        )
    except Exception as exc:  # noqa: BLE001 — a ledger write fault never fails the cycle
        _warn_aa(
            f"{dedupe_key} not written: {_describe_fault(exc)}", "the cycle continues"
        )
        return None


def _describe_fault(exc: Exception) -> str:
    return f"{type(exc).__name__}: {str(exc)[:160]}"


def _warn_aa(cause: str, scope: str) -> None:
    _warn_stage(STAGE_AREA.AA, cause, scope)


def classify_failure_rationale(rationale: str) -> str:
    """Map a persisted proposal rationale → its failure class (the single SoT).

    The de-conflation root-cause fix: consecutive_reject_count must distinguish a
    GENUINE QUALITY reject (a strict/fuzzy candidate the review side refused) from
    a NON-ADJUDICATION failure (infra non-zero exit, quota cap, local budget cap,
    transient overload, chronic timeout, mechanical supersede). The persisted
    history row carries ONLY (status, pattern_label, rationale) — parse_mode is
    NOT a PG column — so the discriminator MUST key on the rationale text emitted
    at the Haiku failure boundary. Anchoring on the LITERAL infra prefixes (the
    f-string heads at the non-zero/quota/budget/transient/timeout branches +
    _SUPERSEDE_REASON) gives one place to teach a future infra-rationale variant.

    Default-to-advance on unknown: an unrecognized rationale is treated as a
    genuine QUALITY reject (FAILURE_CLASS_QUALITY) so the kill mechanism stays
    armed — only a POSITIVELY-matched infra signature is looked past. This is the
    over-skip guard: a true quality reject must still advance the streak.
    """
    text = (rationale or "").strip()
    if not text:
        # Empty rationale carries no quality verdict → non-adjudication.
        return FAILURE_CLASS_SKIPPED
    if text.startswith(REMOVAL_REFUSAL_REASON_PREFIX):
        # ADJUDICATING: the diff was refused on its own evidence, so the streak
        # MUST advance (a pattern the loop cannot express should stop being
        # regenerated). Named apart from quality only so the rows are filterable.
        return FAILURE_CLASS_REMOVAL_REFUSAL
    if text.startswith(_SUPERSEDE_REASON):
        return FAILURE_CLASS_SUPERSEDE
    if text.startswith(_PARKED_PATTERN_REASON):
        return FAILURE_CLASS_PARKED_PATTERN
    if text.startswith(_GENERATION_CLOSED_REASON):
        # Closed before any review side saw it — no verdict.
        return FAILURE_CLASS_SKIPPED
    if text.startswith(_TRIAL_DECISION.VOID_REASON):
        # A void trial never judged the change — no verdict.
        return FAILURE_CLASS_SKIPPED
    # Back-off marker ran no Haiku call → no verdict, as a timeout.
    if text.startswith(
        (HAIKU_TIMEOUT_RATIONALE_PREFIX, TIMEOUT_BACKOFF_RATIONALE_PREFIX)
    ):
        return FAILURE_CLASS_TIMEOUT
    if text.startswith("haiku auth failure"):
        # 401/credential — INFRA, looked PAST by the kill streak (must precede
        # the generic non-zero branch so an auth failure is not mislabeled).
        return FAILURE_CLASS_AUTH
    if text.startswith("haiku non-zero exit"):
        return FAILURE_CLASS_SKIPPED
    if text.startswith("haiku quota limit detected"):
        return FAILURE_CLASS_QUOTA
    if text.startswith("local --max-budget-usd ceiling too low"):
        return FAILURE_CLASS_BUDGET
    if text.startswith("haiku transient overload"):
        return FAILURE_CLASS_TRANSIENT
    if text.startswith(_BELOW_FLOOR_REJECT_PREFIX):
        # Closed-apply terminalization (resolve_floor_terminalization) — a
        # MECHANICAL hold while auto-apply is closed, NOT a quality verdict.
        # It persists 'unadjudicated'
        # ('rejected' on a pre-label schema) — no review side adjudicated it, so it MUST NOT advance
        # the kill streak (the exact de-conflation class for a new reject variant).
        return FAILURE_CLASS_SKIPPED
    if text.startswith("claude CLI not found"):
        # CLI-missing is an infra/environment failure, not a quality verdict.
        return FAILURE_CLASS_SKIPPED
    if text.startswith("target agent file not found"):
        return FAILURE_CLASS_SKIPPED
    if text.startswith("skip_haiku=True"):
        return FAILURE_CLASS_SKIPPED
    # Unrecognized → a genuine quality reject (default-to-advance, armed).
    return FAILURE_CLASS_QUALITY


def derive_cost_guard_state(report: CycleReport) -> str:
    """Derive the cost-guard state enum from the cycle's per-patch failure classes.

    The cost_guard dict carries POLICY params (caps/budgets), not a state enum —
    so the state is computed at cycle end from the aggregate failure_class set:
      - any auth-failure → 'infra_fault'  (a 401/credential outage, NOT spend —
        the monitor chip must show "Auth fault", never a "Spending guard" warning);
      - a genuine quota/budget cap → 'warn' (real spend signal);
      - otherwise → 'ok' (clean / quality-only / quiet night).
    Precedence: infra_fault > warn > ok — a credential outage is the most
    actionable signal and MUST NOT be masked by a co-occurring quota row.

    _pg_push_autoagent_cycle.py reads cost_guard['state'] as the explicit_state
    override (its accepted set includes 'infra_fault').
    """
    classes = {(p.failure_class or "") for p in report.patches}
    if FAILURE_CLASS_AUTH in classes:
        return "infra_fault"
    if FAILURE_CLASS_QUOTA in classes or FAILURE_CLASS_BUDGET in classes:
        return "warn"
    return "ok"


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


def route_failed_pre_verify(
    classification: str, verify_status: str
) -> tuple[str, str, str]:
    """Route a non-safety, pre-verify-FAILED body-auto candidate to its persisted state.

    Returns ``(classification, approval_tier, status_value)``. Two structurally
    distinct pre-verify failures:
      - INFRA non-adjudication (``is_infra_pre_verify_status`` — verifier timeout
        / CLI-missing / non-zero exit): the candidate was never adjudicated →
        leave it ``pending`` (classification unchanged) so it is re-verified next
        cycle and the consecutive_reject kill streak is NOT advanced by an outage.
        approval_tier='' + pre_verify_passed=False keep it off the auto-apply
        SELECT, so no unverified diff is ever applied.
      - GENUINE quality verdict (verifier ran + refused): auto-reject — persist
        ``rejected`` so the row does not fossilize at pending.
    """
    if is_infra_pre_verify_status(verify_status):
        return classification, "", "pending"
    return "reject", "", "rejected"


def get_reject_status(rationale: str) -> str:
    """Terminal status for a 'reject'-classified candidate, keyed on its rationale.

    'rejected' is reserved for a real gate verdict; a rationale the classifier
    reads as non-adjudicating (infra, quota, back-off, supersede, parked) is
    stored 'unadjudicated' — 'rejected' on a pre-label schema (N9 fragment).
    """
    if classify_failure_rationale(rationale) in _NON_ADJUDICATION_CLASSES:
        return "unadjudicated"
    return "rejected"


def consecutive_reject_count(
    pattern_label: str,
    proposal_rows: list[tuple[str, str, str]],
) -> int:
    """Count the leading run of genuine QUALITY rejects covering one pattern label.

    proposal_rows: (status, pattern_label, rationale) newest-first — one shared
    per-agent fetch (_fetch_proposal_history) serves every pattern in the group.

    Walk semantics (newest → oldest):
      - row whose label does not cover this pattern → looked past (no verdict);
      - 'rejected' whose rationale classifies as a NON-ADJUDICATION class
        (supersede / chronic-timeout / generic non-zero exit / quota-limit /
        budget-too-low / transient-overload / empty-or-error) → looked past:
        the candidate was never genuinely adjudicated, so it MUST NOT advance
        the kill streak (the de-conflation root-cause fix);
      - 'unadjudicated' → looked past by status, whatever its rationale;
      - 'rejected' classifying as a genuine QUALITY reject → streak += 1;
      - 'snoozed' (stale-drain, legacy back-off) / 'pending' (not yet adjudicated) /
        'reverted' (human/CLI back-out — terminal-non-resurrectable: it must
        NOT re-arm the candidate the way an accepted change does; pattern
        exclusion is owned by drop_reverted_patterns) → looked past;
      - anything else ('applied' / 'approved') → break — an accepted change
        re-arms the candidate, mirroring consecutive_timeout_count recovery.

    The non-adjudication discrimination is delegated to _is_non_adjudication_reject
    → classify_failure_rationale (the single SoT) so a future infra-rationale
    variant has exactly one place to be taught — never re-introduce a parallel
    rationale.startswith(...) test here, and never an open-coded twin of the
    shared predicate.
    """
    streak = 0
    for status, proposal_label, rationale in proposal_rows:
        if not _covers_pattern_label(pattern_label, proposal_label):
            continue
        if _is_non_adjudication_reject(status, rationale):
            continue
        if status == "rejected":
            streak += 1
            continue
        if status in ("snoozed", "pending", "reverted"):
            continue
        break
    return streak


def covering_apply_count(
    pattern_label: str,
    proposal_rows: list[tuple[str, str, str]],
) -> int:
    """Count APPLIED proposals in the window whose label covers one pattern.

    proposal_rows: (status, pattern_label, rationale) newest-first — the SAME
    shared per-agent fetch consecutive_reject_count walks
    (_fetch_proposal_history), so the cap costs no extra read and needs no new
    observation channel.

    TOTAL, not consecutive, by design: the harm is the ACCUMULATION of stacked
    rules on one live agent body, and an intervening reject does not un-stack an
    already-landed one. That is also exactly what makes this gate non-redundant
    with the reject-streak gate, whose streak an 'applied' row RESETS.

    A 'reverted' row is deliberately NOT discounted here: a human back-out is
    owned by drop_reverted_patterns, which terminalizes first and outranks every
    generation-side verdict, so such a pattern never reaches this counter.
    """
    return sum(
        1
        for status, proposal_label, _rationale in proposal_rows
        if status == "applied"
        and _covers_pattern_label(pattern_label, proposal_label)
    )


def _fetch_proposal_rows(
    target_agent: str,
    select_sql: str,
    params: tuple[object, ...],
    log_label: str,
) -> list[tuple] | None:
    """Shared PG fetch + fail-OPEN plumbing for the per-agent proposal readers.

    Owns the ``HAS_PG_LOOP_WRITE``/``target_agent`` gate, the connect + execute +
    ``fetchall``, and the broad-except fail-OPEN stderr — returning the RAW
    ``cur.fetchall()`` rows for the caller to normalize. Each caller keeps its OWN
    ``select_sql`` + ``params``; the projection is NEVER widened here. PG off /
    read error → ``None`` (a read failure must never snooze or terminalize a
    healthy pattern).
    """
    if not HAS_PG_LOOP_WRITE or not target_agent:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, params)
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not snooze/terminalize
        sys.stderr.write(
            f"[daemon-cycle] {log_label}: PG read failed for "
            f"agent={target_agent} — fail-open: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def _fetch_proposal_history(
    target_agent: str,
) -> list[tuple[str, str, str]] | None:
    """Recent proposal adjudication history for one agent, newest-first.

    Bounded LIMIT 50 mirrors consecutive_timeout_count (only recent history
    matters for a back-off decision). PG unavailable / read error → None
    (fail-OPEN: a read failure must never snooze a healthy pattern).

    This LIMIT also bounds every count stamped into a reason template ({n} in
    the reject-streak and apply-cap reasons), which is what lets
    test_reason_tail_budget.py check those budgets at a three-digit width.
    Raising it past 999 means widening _WIDEST_SUBSTITUTION there in the same
    change, or an over-long reason gets sliced silently with the test green.
    """
    select_sql = (
        "SELECT status::text, pattern_label, rationale "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT 50"
    )
    rows = _fetch_proposal_rows(
        target_agent, select_sql, (target_agent,), "reject-streak"
    )
    if rows is None:
        return None
    return [
        (status or "", label or "", rationale or "")
        for status, label, rationale in rows
    ]


def _fetch_pending_modify_diffs(
    target_agent: str,
) -> list[tuple[str, str, str]] | None:
    """Recent PENDING proposal diffs for one agent, newest-first.

    Feeds the non-auto-fixable gate (``drop_non_auto_fixable_patterns``): the gate
    matches each intake pattern against these rows via ``_covers_pattern_label`` and
    probes the diff with ``_diff_modifies_out_of_region``. SEPARATE projection from
    the shared ``_fetch_proposal_history`` (do NOT widen that one — its docstring
    forbids it): this SELECTs ``proposed_diff`` + ``target_file`` and filters on
    ``status='pending'``.

    Mirrors ``_fetch_proposal_history``'s connection + fail-OPEN discipline:
    ``HAS_PG_LOOP_WRITE`` gate and PG off / read error → ``None`` (a read failure
    must never terminalize a healthy pattern).

    Returns:
        ``[(pattern_label, proposed_diff, target_file), ...]`` newest-first (≤ 50),
        ``[]`` when PG holds no pending rows, ``None`` on PG-off / read error.
    """
    select_sql = (
        "SELECT pattern_label, proposed_diff, target_file "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND status = 'pending' "
        "AND proposed_diff IS NOT NULL "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT 50"
    )
    rows = _fetch_proposal_rows(
        target_agent, select_sql, (target_agent,), "non-auto-fixable"
    )
    if rows is None:
        return None
    return [
        (label or "", diff or "", target_file or "")
        for label, diff, target_file in rows
    ]


def _fetch_pre_verify_failures(
    target_agent: str,
    limit: int = PRE_VERIFY_FAILURES_LIMIT,
) -> list[tuple[dict, str]] | None:
    """Recent pre_verify-FAILED proposal shapes for one agent, newest-first.

    Optimizer-side memory (SkillOpt R2): the generator prepends these known-bad
    diff shapes into its prompt so it learns to avoid them. SEPARATE from the
    shared ``_fetch_proposal_history`` projection (do NOT widen that one) — this
    SELECTs the pre-verify detail (``pre_verify_axes`` JSONB + ``rationale``)
    and filters on ``pre_verify_passed = false``, verifier verdicts only: an
    ``error:*`` outage or a ``skipped:*`` skip judged no diff shape, so it is
    excluded in SQL and never takes a ``limit`` slot.

    Mirrors ``_fetch_proposal_history``'s connection + fail-OPEN discipline:
    ``HAS_PG_LOOP_WRITE`` gate (``_pg_connect`` is unbound when psycopg is
    absent — same import as the proposal-history reader) and PG off / read
    error → ``None`` (never raise — a memory miss must never block generation).

    Returns:
        ``[(pre_verify_axes_dict, rationale), ...]`` newest-first (≤ ``limit``),
        ``[]`` when PG holds no failed rows, ``None`` on PG-off / read error.
    """
    if not HAS_PG_LOOP_WRITE or not target_agent:
        return None

    select_sql = (
        "SELECT pre_verify_axes, rationale "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND pre_verify_passed = false "
        "AND pre_verify_status NOT LIKE %s "
        "AND pre_verify_status NOT LIKE %s "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT %s"
    )
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(select_sql, (target_agent, "error:%", "skipped:%", limit))
                return [
                    (axes if isinstance(axes, dict) else {}, rationale or "")
                    for axes, rationale in cur.fetchall()
                ]
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not block generation
        sys.stderr.write(
            f"[daemon-cycle] avoid-memory: pre-verify-failure read failed for "
            f"agent={target_agent} — fail-open: "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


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


def _fetch_landed_proposals(
    target_agent: str,
    limit: int = LANDED_HISTORY_LIMIT,
) -> list[tuple[int, str, str]] | None:
    """Recently APPLIED proposals with no live pre-registration, newest-first.

    The feedback half of the optimizer-side memory: the generator is told what it
    already landed so it builds on those rules instead of re-proposing them.
    SEPARATE projection from the sibling readers (do NOT widen theirs) — this one
    SELECTs the patch text and filters on the terminal ``applied`` status. A trialled
    proposal renders in the prior-attempts block instead; it is dropped in SQL,
    before the limit, so trialled rows never crowd out legacy ones.

    Mirrors the sibling fail-OPEN discipline: PG off / read error → ``None``
    (a memory miss must never block generation).

    Returns:
        ``[(proposal_id, pattern_label, proposed_diff), ...]`` newest-first
        (≤ ``limit``), ``[]`` when PG holds no such rows, ``None`` on PG-off / read error.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    select_sql = (
        "SELECT id, pattern_label, proposed_diff "
        "FROM core.autoagent_proposals "
        "WHERE target_agent = %s AND status::text = 'applied' "
        "AND proposed_diff IS NOT NULL "
        "AND NOT EXISTS (SELECT 1 FROM core.autoagent_trial_ledger t "
        "WHERE t.event = %s AND (t.payload->>'proposal_id')::bigint = autoagent_proposals.id) "
        "ORDER BY cycle_date DESC, id DESC "
        "LIMIT %s"
    )
    params = (target_agent, TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION, limit)
    rows = _fetch_proposal_rows(target_agent, select_sql, params, "landed-history")
    if rows is None:
        return None
    return [(proposal_id, label or "", diff or "") for proposal_id, label, diff in rows]


class PriorAttempt(NamedTuple):
    proposal_id: int
    label: str
    status: str
    diff: str
    look: dict | None  # the trial's latest live look payload
    decision: dict | None  # its live decision payload


def _fetch_prior_attempts(
    target_agent: str,
    limit: int = PRIOR_ATTEMPTS.LIMIT,
) -> list[PriorAttempt] | None:
    """The agent's trialled proposals, newest pre-registration first, with their ledger effect.

    Joined by the proposal id the live pre-registration payload carries. Fail-OPEN as
    the sibling readers: PG off / read error → ``None``.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    event = TRIAL_LEDGER.EVENT
    params = (event.LIVE_LOOK, event.LIVE_PREREGISTRATION, target_agent, limit)
    rows = _fetch_proposal_rows(target_agent, PRIOR_ATTEMPTS.SQL, params, "prior-attempts")
    if rows is None:
        return None
    return [
        PriorAttempt(
            proposal_id,
            label or "",
            status or "",
            diff or "",
            look if isinstance(look, dict) else None,
            decision if isinstance(decision, dict) else None,
        )
        for proposal_id, label, status, diff, look, decision in rows
    ]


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


def _covers_pattern_label(pattern_label: str, proposal_label: str) -> bool:
    """Numeric-stripped containment — matches legacy numeric proposal labels and
    the consolidated multi-signal label ("<agent> multi-signal consolidation (a / b)").

    Both sides are first canonicalized to the FAIL signature core (SOFT→FAIL) so the
    FAIL-anchored intake ``pattern_label`` and a remapped SOFT stored
    ``proposal_label`` still cover each other after the display decouple + data
    relabel (without it the reject-streak / non-auto-fixable gates would stop
    terminalizing pattern-1 rows → re-emit regression). G2-compliant: keyed on the
    stable FAIL literals, no signature rename.
    """
    canon_pattern = _canon_cover_label(pattern_label or "")
    needle = _PATTERN_NUMERIC_RE.sub("", canon_pattern).strip()
    if not needle:
        needle = canon_pattern.strip()
    if not needle:
        return False
    hay = _PATTERN_NUMERIC_RE.sub("", _canon_cover_label(proposal_label or ""))
    return needle in hay


def _warn_pattern_skip(
    agent: str,
    signature: str,
    event_ts: str,
    *,
    eval_result: str,
    reason: str,
    skip_loop_emit: bool = False,
) -> None:
    """Skipped/snoozed pattern → stderr WARN + loop-event emit, never silent.

    Same observability contract as _warn_roster_mismatch (Precondition
    Loud-Fail): eval_result rows in core.autoagent_loop_events surface the drop
    to the monitor; the stderr line carries the recompute / streak detail.
    skip_loop_emit (no-write cycle) keeps the WARN and writes no loop event.
    """
    sys.stderr.write(
        f"[daemon-cycle] WARN: pattern {eval_result} — agent={agent} "
        f"({signature[:80]!r}): {reason}\n"
    )
    if not skip_loop_emit:
        _emit_gate_loop_event(agent, event_ts, eval_result)


def _emit_gate_loop_event(
    agent: str,
    event_ts: str,
    eval_result: str,
    *,
    event_subject: str | None = None,
) -> None:
    """Shared loop-event envelope for the pattern-gate observability helpers.

    Lives once so a schema change to core.autoagent_loop_events cannot land on the
    skip path and miss the fail-open path.

    event_subject: None = census class, keyed per (day, agent, cause); a subject =
    verdict class for a writer verdict cause — the writer refuses either mismatch.
    """
    _invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": agent[:64],  # varchar(64) guard — mirrors the aggregator
                "eval_result": eval_result,
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": event_subject,
            },
        }
    )


# -- Applied-proposal discharge (link-keyed) ---------------------------------
#
# An applied proposal's patch lands but the core.learning_log row it was
# generated from stays 'identified', so its frequency keeps growing and the
# same prose rule re-fires stricter every cycle. This stage follows the
# proposal's learning_pattern_id link to that row and discharges it to terminal
# 'applied'. An unlinked (legacy) proposal discharges nothing: no label is read.
#
# Coverage resolution below is PATTERN-FIRST: iterate the agent's stored rows
# (row ids already in hand) and ask _covers_pattern_label whether a proposal
# label covers each. Nothing is reconstructed from the label, so a constituent's
# nested parentheses sit inside the haystack instead of being parsed.

# Apply-side status-flip window. 2 days against a daily cycle = one cycle of
# overlap; a re-discharge is a no-op (the SQL terminal guard reports not-matched).
DISCHARGE_WINDOW_DAYS = int(
    os.environ.get("AUTOAGENT_DISCHARGE_WINDOW_DAYS", "2") or "2"
)

# Unlinked rows are selected too, so the stage can count the legacy rows it skips.
_APPLIED_FOR_DISCHARGE_SELECT_SQL = (
    "SELECT id, learning_pattern_id "
    "FROM core.autoagent_proposals "
    "WHERE status::text = 'applied' AND reviewed_at IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)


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


def get_pattern_rows_by_agent() -> dict[str, list[dict]] | None:
    """Untruncated core.learning_log intake rows indexed by bare agent key.

    Read ONCE per cycle and shared across every proposal in the window: several
    proposals commonly target the same agent, and a per-proposal read multiplies
    the query for no new information.

    Deliberately NOT read_user_pending_patterns' result — that list is
    roster-filtered (cross-cutting and roster-mismatch rows skipped) and
    agent-capped downstream, so a linked row outside it would never discharge,
    its frequency would keep growing, and it would re-fire.

    Helper import absent → None, reported by the caller as an OUTAGE. A read
    ERROR degrades upstream to [] (the intake module's own fail-open), so the
    applied-proposal read — which does return None — is the outage canary.
    """
    if not HAS_PG_PATTERN_READ:
        return None
    rows = _pg_read_pending_patterns()
    if rows is None:
        return None
    return _index_rows_by_agent(rows)


def get_coverage_rows_by_agent() -> dict[str, list[dict]] | None:
    """Status-agnostic core.learning_log rows indexed by bare agent key.

    The intake index answers "which covered rows may still be discharged"; this
    one answers "which rows does the label cover at all", terminal rows included.
    Helper import absent or read failure → None, never an empty index, so an
    outage cannot read as "no stored row".
    """
    if not HAS_PG_PATTERN_READ:
        return None
    rows = _pg_read_coverage_patterns()
    if rows is None:
        return None
    return _index_rows_by_agent(rows)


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

    A shape the matcher cannot resolve yields an empty list, never a guess.
    """
    covered: list[int] = []
    for row in rows_by_agent.get(_canon_agent_key(agent), ()):
        signature = row.get("pattern_signature") or ""
        # signature = "<label>|<agent>" (aggregator UPSERT contract).
        if _covers_pattern_label(signature.rsplit("|", 1)[0], proposal_label):
            covered.append(row["id"])
    return covered


def _fetch_applied_for_discharge() -> list[tuple] | None:
    """(id, learning_pattern_id) for proposals applied inside the window.

    Deliberately not _fetch_applied_proposals: that one carries LIMIT 50 and the
    90-day outcome-read horizon, so reusing it would re-import on the proposal
    side the same silent truncation the untruncated pattern read exists to avoid.

    PG off / read error → None, which the caller reports as an OUTAGE, never as
    "nothing to discharge".
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(_APPLIED_FOR_DISCHARGE_SELECT_SQL, (DISCHARGE_WINDOW_DAYS,))
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — outage, reported as such by caller
        sys.stderr.write(
            f"[daemon-cycle] discharge: applied-proposal read failed — "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def discharge_applied_patterns(
    applied_rows: list[tuple] | None,
    rows_by_agent: dict[str, list[dict]] | None,
    *,
    live: bool,
) -> DischargeReport:
    """Discharge the pattern row each proposal applied this window links to.

    Only a linked row still in the intake index transitions: an unlinked proposal
    or a row the intake read dropped (terminal, dormant, outside the intake tiers)
    is counted and skipped, never resolved another way — a dropped row that is not
    terminal is also WARNed (_report_outside_intake). An unreadable input is an
    outage, so the stage can never fall back to an agent's whole row set.

    live: False in a no-write cycle — the rows that would transition are logged.
    """
    if applied_rows is None or rows_by_agent is None:
        sys.stderr.write(
            "[daemon-cycle] WARN: discharge SKIPPED this cycle — read outage "
            "(applied-proposal or pattern read unavailable); this is NOT "
            "'nothing to discharge', and no row was transitioned\n"
        )
        return DischargeReport(True, [], [], [], [], [])

    intake_ids = {row["id"] for rows in rows_by_agent.values() for row in rows}
    report = DischargeReport(False, [], [], [], [], [])
    outside_links: list[tuple[int, int]] = []
    for proposal_id, pattern_id in applied_rows:
        if pattern_id is None:
            report.unlinked.append(proposal_id)
        elif pattern_id not in intake_ids:
            report.outside_intake.append(proposal_id)
            outside_links.append((proposal_id, pattern_id))
        elif not live:
            report.would_discharge.append(pattern_id)
        else:
            _discharge_linked_row(proposal_id, pattern_id, report)
    _report_outside_intake(outside_links, live=live)

    skipped_summary = (
        f"{len(report.unlinked)} unlinked proposal(s) skipped, "
        f"{len(report.outside_intake)} linked to a row outside intake "
        f"{sorted(report.outside_intake)}"
    )
    if live:
        sys.stderr.write(
            f"[daemon-cycle] discharge: {len(report.discharged)} row(s) transitioned "
            f"{sorted(report.discharged)}, {len(report.failed)} failed "
            f"{sorted(report.failed)}; {skipped_summary}\n"
        )
    else:
        sys.stderr.write(
            f"[daemon-cycle] discharge (dry-run, no-write cycle): would-discharge "
            f"{len(report.would_discharge)} row(s) {sorted(report.would_discharge)}; "
            f"{skipped_summary}\n"
        )
    return report


def _discharge_linked_row(proposal_id: int, pattern_id: int, report: DischargeReport) -> None:
    """One transition; a not-matched answer (row went terminal since the read) lands nowhere."""
    result = _pg_discharge_learning_pattern(
        pattern_id, f"discharged by applied proposal id={proposal_id}"
    )
    if result.outcome == DISCHARGE_APPLIED:
        report.discharged.append(pattern_id)
    elif result.outcome == DISCHARGE_FAILED:
        report.failed.append(pattern_id)
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge transition failed — "
            f"learning_log id={pattern_id} (proposal id={proposal_id}); the "
            "call never completed, retried next cycle\n"
        )


def _report_outside_intake(links: list[tuple[int, int]], *, live: bool) -> None:
    """Classify each (proposal id, row id) link the intake read dropped.

    A terminal row is the benign window overlap, left to the summary count. A
    non-terminal one is stranded once the window passes and re-fires back in
    intake, so it is loud (Precondition Loud-Fail's third leg). The status-agnostic
    read runs only when such a link exists.
    """
    if not links:
        return
    coverage_by_agent = get_coverage_rows_by_agent()
    if coverage_by_agent is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge — status-agnostic read outage; "
            f"{len(links)} link(s) outside intake unclassified (proposals "
            f"{sorted(proposal_id for proposal_id, _ in links)}), a stranded row "
            "is NOT ruled out\n"
        )
        return
    rows_by_id = {row["id"]: row for rows in coverage_by_agent.values() for row in rows}
    event_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00.000Z")
    for proposal_id, pattern_id in links:
        _warn_stranded_link(
            proposal_id, pattern_id, rows_by_id.get(pattern_id), event_ts, live=live
        )


def _warn_stranded_link(
    proposal_id: int, pattern_id: int, row: dict | None, event_ts: str, *, live: bool
) -> None:
    """WARN for an absent or non-terminal linked row; the verdict event only in a writing cycle."""
    if row is None:
        sys.stderr.write(
            f"[daemon-cycle] WARN: discharge — applied proposal id={proposal_id} links "
            f"learning_log id={pattern_id}, absent from the status-agnostic read\n"
        )
        return
    if row.get("status") in PATTERN_TERMINAL_STATUSES:
        return
    agent = row.get("agent") or ""
    sys.stderr.write(
        f"[daemon-cycle] WARN: pattern {DISCHARGE_EVENT_INTAKE_MISS} — agent={agent} "
        f"({(row.get('pattern_signature') or '')[:80]!r}): applied proposal "
        f"id={proposal_id} links non-terminal row {pattern_id} ({row.get('status')}) "
        "absent from the intake read — not discharged, stranded once the window passes\n"
    )
    if live:
        # Namespaced — a learning_log row id and a proposal id collide as bare integers.
        _emit_gate_loop_event(
            agent,
            event_ts,
            DISCHARGE_EVENT_INTAKE_MISS,
            event_subject=f"proposal:{proposal_id}",
        )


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


# -- Parked-pattern apply guard ----------------------------------------------

# Head of every guarded-reject rationale. classify_failure_rationale prefix-tests it and
# the monitor reject-bucket route stores it as a LIKE marker — compose tails onto it.
_PARKED_PATTERN_REASON = "covering pattern parked before apply"

# Actor token from the same closed set. The guard stamps WHO moved the row; the
# verdict instant stays unwritten, since nothing here adjudicated it.
_PARKED_PATTERN_ACTOR = "daemon-cycle-parked-guard"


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


def update_parked_proposal_status(parked: list[dict]) -> list[int]:
    """Transition parked proposals still pending/snoozed → 'unadjudicated'; return those ids.

    Same shape as the same-agent supersede: status through the shared fragment +
    rationale + actor, one transaction. A row that left pending/snoozed since
    selection is left untouched.
    """
    if not parked:
        return []
    if not HAS_PG_LOOP_WRITE:
        raise RuntimeError("proposal write helper unavailable (psycopg/helper import failed)")
    update_sql = (
        "UPDATE core.autoagent_proposals "
        f"SET status = {_PG_PROPOSAL_STATUS_SQL}, rationale = %s, reviewed_by = %s "
        "WHERE status IN ('pending', 'snoozed') AND id = %s "
        "RETURNING id"
    )
    rejected: list[int] = []
    with _pg_connect() as conn:
        with conn.cursor() as cur:
            for entry in parked:
                rows = _build_row_status_text(entry["rows"])
                rationale = f"{_PARKED_PATTERN_REASON} (rows {rows})"
                cur.execute(
                    update_sql,
                    ("unadjudicated", rationale, _PARKED_PATTERN_ACTOR, entry["proposal_id"]),
                )
                rejected.extend(row[0] for row in cur.fetchall())
        conn.commit()
    return rejected


def _emit_parked_pattern_guard(stdin_text: str, *, reject_parked: bool) -> int:
    """CLI arm: one JSON verdict line `{"guarded": [...], "rejected": [...]}` on stdout.

    stdin = the apply stage's PATCH_ROWS JSON lines (proposal_id, pattern_agent,
    pattern_label read; other keys ignored). Any failure → empty stdout + a named exit,
    and the stderr line names the interpreter, since one without psycopg fails every read.
    """
    try:
        triples = [json.loads(line) for line in stdin_text.splitlines() if line.strip()]
        coverage_by_agent = get_coverage_rows_by_agent()
        if coverage_by_agent is None:
            raise RuntimeError("status-agnostic pattern read failed or is unavailable")
        parked = find_parked_proposals(triples, coverage_by_agent)
        rejected = update_parked_proposal_status(parked) if reject_parked else []
    except Exception as exc:  # noqa: BLE001 — loud-fail: named exit code, nothing applies
        sys.stderr.write(
            f"[daemon-cycle] parked-pattern guard FAILED: {type(exc).__name__}: "
            f"{str(exc)[:200]} (interpreter={sys.executable} "
            f"python {sys.version.split()[0]}, pattern read import ok="
            f"{HAS_PG_PATTERN_READ}) — nothing applies this run\n"
        )
        return ExitCode.PARKED_GUARD_FAILURE
    for entry in parked:
        rows = _build_row_status_text(entry["rows"])
        outcome = "rejected" if entry["proposal_id"] in rejected else "not applied"
        sys.stderr.write(
            f"[daemon-cycle] parked-pattern guard: proposal id={entry['proposal_id']} "
            f"covers only terminal row(s) [{rows}] — {outcome}\n"
        )
    sys.stdout.write(json.dumps({"guarded": parked, "rejected": rejected}) + "\n")
    return 0


# -- Post-apply regression gate ---------------------------------------------
#
# alert_post_apply_regression() emits a 'post-apply-regression' loop event and
# stops there; the verdict had no consumer. This is that consumer: while a
# warning is live, the pattern rows the regressing proposal covered may not
# re-fire for that agent.
#
# The warning row carries only (event_ts, agent, eval_result) — no pattern and
# no proposal identity. Per-pattern granularity comes from the join the detector
# deliberately built: event_ts IS the proposal's own apply timestamp, so the
# warning resolves to its proposal by (timestamp, agent) and then to that
# proposal's covered rows through R4's resolver. Blocking by agent instead would
# be the whole-agent lockout this gate exists to avoid.

REGRESSION_LIVENESS_ENV = "AUTOAGENT_REGRESSION_LIVENESS_DAYS"
# How long ONE degradation observation still binds a decision — deliberately not
# PG_OUTCOME_LOOKBACK_DAYS, which is a data-read horizon sized so a rate sample
# has rows behind it. 14 days is 2x the 7-day sustain window and, against a daily cycle, is 14 chances for a fresh apply to re-raise
# a warning that still deserves to bind.
REGRESSION_LIVENESS_DAYS = int(
    os.environ.get(REGRESSION_LIVENESS_ENV, "14") or "14"
)
# Live exclusion is opt-in; dry-run is the default (file env convention).
REGRESSION_GATE_LIVE_ENV = "AUTOAGENT_REGRESSION_GATE_LIVE"

_REGRESSION_WARNINGS_SELECT_SQL = (
    "SELECT event_ts, agent "
    "FROM core.autoagent_loop_events "
    "WHERE eval_result = %s AND event_ts IS NOT NULL AND agent IS NOT NULL "
    "AND event_ts > now() - make_interval(days => %s) "
    "ORDER BY event_ts DESC"
)

# status 'reverted' is SELECTed, not filtered out: a human back-out releases the
# gate early, and the release is decided in python so it is testable.
_REGRESSION_PROPOSALS_SELECT_SQL = (
    "SELECT id, target_agent, reviewed_at, pattern_label, status::text "
    "FROM core.autoagent_proposals "
    "WHERE status::text IN ('applied', 'reverted') AND reviewed_at IS NOT NULL "
    "AND target_agent IS NOT NULL AND pattern_label IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)


class RegressionGateReport(NamedTuple):
    """Gate verdict for one cycle — an indeterminate read is never an empty set."""

    indeterminate: bool
    blocked_rows: frozenset[int]
    entries: tuple[tuple[str, int, int], ...]  # (agent, row_id, warning_age_days)


def _as_utc(value: object) -> datetime | None:
    """UTC-aware datetime from a stored timestamp, or None when unparseable."""
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def find_regression_blocked_rows(
    warnings: list[tuple] | None,
    applied_rows: list[tuple] | None,
    rows_by_agent: dict[str, list[dict]] | None,
    *,
    now: datetime | None = None,
) -> RegressionGateReport:
    """Pattern rows bound by a LIVE regression warning, with each warning's age.

    Args:
        warnings: ``[(event_ts, agent), ...]`` post-apply-regression loop events.
        applied_rows: ``[(id, target_agent, reviewed_at, pattern_label, status), ...]``.
        rows_by_agent: the untruncated per-agent pattern index (R4's read).
        now: liveness reference instant (injected by tests).

    The fail direction is SPLIT and the split is the point: an INDETERMINATE
    verdict — an unreadable input or an unparseable timestamp — reports
    ``indeterminate`` and blocks every candidate that cycle, because there is no
    per-pattern verdict to key on. A CLEANLY ABSENT verdict (read succeeded, no
    warning) admits; absence is the normal state for most rows, so conflating
    the two would halt the loop entirely.

    A warning binds only while its proposal is inside REGRESSION_LIVENESS_DAYS,
    so the block is self-releasing without any actor having to act. A 'reverted'
    status releases earlier — an accelerator, never the only path.
    """
    if warnings is None or applied_rows is None or rows_by_agent is None:
        return RegressionGateReport(True, frozenset(), ())

    reference = now or datetime.now(timezone.utc)
    live_window_seconds = REGRESSION_LIVENESS_DAYS * 86400

    proposals: dict[tuple[datetime, str], list[tuple[str, str]]] = {}
    for _proposal_id, agent, reviewed_at, label, status in applied_rows:
        applied_ts = _as_utc(reviewed_at)
        if applied_ts is None:
            return RegressionGateReport(True, frozenset(), ())
        key = (applied_ts, _canon_agent_key(agent or ""))
        proposals.setdefault(key, []).append((label or "", status or ""))

    blocked: set[int] = set()
    entries: list[tuple[str, int, int]] = []
    for event_ts, agent in warnings:
        warned_at = _as_utc(event_ts)
        if warned_at is None:
            return RegressionGateReport(True, frozenset(), ())
        age_seconds = (reference - warned_at).total_seconds()
        if age_seconds >= live_window_seconds:
            continue
        age_days = int(age_seconds // 86400)
        for label, status in proposals.get(
            (warned_at, _canon_agent_key(agent or "")), ()
        ):
            if status != "applied":
                continue
            for row_id in find_covered_pattern_rows(label, agent or "", rows_by_agent):
                if row_id in blocked:
                    continue
                blocked.add(row_id)
                entries.append((agent or "", row_id, age_days))

    return RegressionGateReport(False, frozenset(blocked), tuple(entries))


def regression_gate_live_enabled() -> bool:
    """True only on an explicit opt-in — dry-run is the default."""
    return os.environ.get(REGRESSION_GATE_LIVE_ENV, "").strip().lower() in {
        "1",
        "true",
        "yes",
    }


def _fetch_regression_warnings() -> list[tuple] | None:
    """Post-apply regression loop events inside the liveness window, newest-first.

    PG off / read error → None, reported by the caller as INDETERMINATE.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    _REGRESSION_WARNINGS_SELECT_SQL,
                    (POST_APPLY_REGRESSION_EVAL_RESULT, REGRESSION_LIVENESS_DAYS),
                )
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-CLOSED, reported by caller
        sys.stderr.write(
            f"[daemon-cycle] regression gate: warning read failed — "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def _fetch_proposals_for_regression_gate() -> list[tuple] | None:
    """Applied/reverted proposals inside the liveness window, newest-first.

    Deliberately not _fetch_applied_proposals: that one carries LIMIT 50 and the
    90-day outcome-read horizon, so a truncated read would silently un-block.
    PG off / read error → None, reported by the caller as INDETERMINATE.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    _REGRESSION_PROPOSALS_SELECT_SQL, (REGRESSION_LIVENESS_DAYS,)
                )
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — fail-CLOSED, reported by caller
        sys.stderr.write(
            f"[daemon-cycle] regression gate: proposal read failed — "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def build_regression_gate_report(
    rows_by_agent: dict[str, list[dict]] | None,
) -> RegressionGateReport:
    """Read this cycle's verdict once and publish its would-block set loudly."""
    report = find_regression_blocked_rows(
        _fetch_regression_warnings(),
        _fetch_proposals_for_regression_gate(),
        rows_by_agent,
    )
    live = regression_gate_live_enabled()
    if report.indeterminate:
        sys.stderr.write(
            "[daemon-cycle] WARN: regression gate INDETERMINATE — verdict read "
            "failed or returned an unparseable row. FAIL-CLOSED (this file's "
            "only inverted read: over-proposing is the disease, so a one-cycle "
            "pause errs safely): every candidate is blocked for THIS cycle "
            f"only{'' if live else ' (dry-run: nothing excluded)'}; the next "
            "cycle re-reads and admits normally\n"
        )
        return report

    members = ", ".join(
        f"agent={agent} row={row_id} warning_age={age}d"
        for agent, row_id, age in report.entries
    )
    sys.stderr.write(
        f"[daemon-cycle] regression gate "
        f"({'live' if live else f'dry-run, {REGRESSION_GATE_LIVE_ENV} unset'}): "
        f"would-block {len(report.blocked_rows)} row(s) [{members}]"
        f"{'' if live else '; nothing excluded this cycle'}\n"
    )
    return report


def drop_regression_blocked_patterns(
    agent: str,
    patterns: list[Pattern],
    report: RegressionGateReport,
    *,
    live: bool,
) -> list[Pattern]:
    """Drop this agent's patterns bound by a live regression warning.

    Dry-run keeps everything — the report is still published, since the deploy
    gate is checked against that would-block set. Nothing is terminalized: the
    block lapses when the warning ages out of the liveness window, so a pattern
    suppressed here returns on its own.
    """
    if not live:
        return patterns
    if report.indeterminate:
        sys.stderr.write(
            f"[daemon-cycle] WARN: regression gate blocked all {len(patterns)} "
            f"candidate(s) for agent={agent} — indeterminate verdict, THIS cycle "
            "only\n"
        )
        return []
    kept = [p for p in patterns if p.row_id not in report.blocked_rows]
    if len(kept) != len(patterns):
        sys.stderr.write(
            f"[daemon-cycle] regression gate: {len(patterns) - len(kept)} "
            f"pattern(s) blocked for agent={agent} — covered by a live "
            "post-apply regression warning\n"
        )
    return kept


# -- Attribution-confound signature -----------------------------------------
#
# "Patches applied, budget-overage rate unchanged" is the observable consequence
# of a signal that cannot name its actor: core.budget_overages carries the agent,
# the tool-use count, the budget and the crossing percentage, so an over-packed
# delegation and an undisciplined agent produce literally the same row. This
# makes that consequence computable per agent instead of invisible.
#
# Row shape follows the sibling regression detector exactly (Decision 6): the
# event table has no text payload and one decimal column, so the verdict rides
# the row while both rates ride the daemon log line.
#
# DETECTION-ONLY — it owns no gate and no transition, so no lockout is reachable
# from here; the only write is the loop event.

CONFOUND_SIGNATURE_EVAL_RESULT = "attribution-confound"  # VARCHAR(32) verdict
CONFOUND_WINDOW_ENV = "AUTOAGENT_CONFOUND_WINDOW_DAYS"
# Apply-window AND pre-window span. 14 days = 2x the 7-day sustain window, the
# same proportion the stale window uses, and enough days for a daily-cycle rate
# to have rows behind it on both sides of an apply.
CONFOUND_WINDOW_DAYS = int(os.environ.get(CONFOUND_WINDOW_ENV, "14") or "14")
# Relative fall in the per-day overage rate that counts as the patch working.
CONFOUND_MATERIAL_DROP = 0.20
# Below this much elapsed post-apply time a rate is an artifact of its divisor.
CONFOUND_MIN_POST_DAYS = 1.0

_APPLIED_FOR_CONFOUND_SELECT_SQL = (
    "SELECT target_agent, reviewed_at "
    "FROM core.autoagent_proposals "
    "WHERE status::text = 'applied' AND reviewed_at IS NOT NULL "
    "AND target_agent IS NOT NULL "
    "AND reviewed_at > now() - make_interval(days => %s) "
    "ORDER BY reviewed_at DESC"
)

_OVERAGE_ROWS_SELECT_SQL = (
    "SELECT agent_type, ts "
    "FROM core.budget_overages "
    "WHERE agent_type IS NOT NULL "
    "AND ts > now() - make_interval(days => %s)"
)


class ConfoundSignature(NamedTuple):
    """One agent's "patches landed, overage rate did not move" observation."""

    agent: str
    event_ts: datetime  # the agent's latest apply in the window — the dedup key
    applied_count: int
    pre_rate: float  # overage crossings per day before that apply
    post_rate: float  # overage crossings per day after it


def find_confound_signatures(
    applied_rows: list[tuple] | None,
    overage_rows: list[tuple] | None,
    *,
    now: datetime | None = None,
) -> tuple[ConfoundSignature, ...]:
    """Agents whose patches landed without a material fall in the overage rate.

    Args:
        applied_rows: ``[(target_agent, reviewed_at), ...]`` applied proposals.
        overage_rows: ``[(agent_type, ts), ...]`` core.budget_overages crossings.
        now: post-window end instant (injected by tests).

    An unreadable input yields NO signature: a detector that fabricates on a
    failed read manufactures the very evidence it exists to collect. An agent
    with no pre-apply crossing yields none either — there was nothing to reduce.
    """
    if applied_rows is None or overage_rows is None:
        return ()

    reference = now or datetime.now(timezone.utc)
    boundaries: dict[str, datetime] = {}
    applied_counts: dict[str, int] = {}
    display: dict[str, str] = {}
    for agent, reviewed_at in applied_rows:
        applied_ts = _as_utc(reviewed_at)
        if applied_ts is None:
            continue
        key = _canon_agent_key(agent or "")
        applied_counts[key] = applied_counts.get(key, 0) + 1
        display.setdefault(key, agent or "")
        latest = boundaries.get(key)
        if latest is None or applied_ts > latest:
            boundaries[key] = applied_ts

    crossings: dict[str, list[datetime]] = {}
    for agent, ts in overage_rows:
        crossed_at = _as_utc(ts)
        if crossed_at is None:
            continue
        crossings.setdefault(_canon_agent_key(agent or ""), []).append(crossed_at)

    found: list[ConfoundSignature] = []
    for key, boundary in boundaries.items():
        post_days = (reference - boundary).total_seconds() / 86400
        if post_days < CONFOUND_MIN_POST_DAYS:
            continue
        pre_start = boundary - timedelta(days=CONFOUND_WINDOW_DAYS)
        agent_crossings = crossings.get(key, ())
        pre_count = sum(1 for ts in agent_crossings if pre_start <= ts < boundary)
        post_count = sum(1 for ts in agent_crossings if boundary <= ts <= reference)
        pre_rate = pre_count / CONFOUND_WINDOW_DAYS
        post_rate = post_count / post_days
        if pre_rate <= 0:
            continue
        if post_rate < pre_rate * (1 - CONFOUND_MATERIAL_DROP):
            continue
        found.append(
            ConfoundSignature(
                display.get(key, key),
                boundary,
                applied_counts.get(key, 0),
                pre_rate,
                post_rate,
            )
        )
    return tuple(found)


def _fetch_applied_for_confound() -> list[tuple] | None:
    """(target_agent, reviewed_at) for proposals applied inside the window.

    Deliberately not _fetch_applied_proposals: that one carries LIMIT 50 and the
    90-day outcome-read horizon, so a truncated read would silently under-report
    which agents actually received a patch. PG off / read error → None, reported
    by the caller as an OUTAGE.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(_APPLIED_FOR_CONFOUND_SELECT_SQL, (CONFOUND_WINDOW_DAYS,))
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — outage, reported as such by caller
        sys.stderr.write(
            f"[daemon-cycle] confound signature: applied-proposal read failed — "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def _fetch_overage_rows() -> list[tuple] | None:
    """(agent_type, ts) budget crossings spanning both sides of the apply window.

    2x the window: an apply at the far edge still needs a full pre-window behind
    it. PG off / read error → None, reported by the caller as an OUTAGE.
    """
    if not HAS_PG_LOOP_WRITE:
        return None
    try:
        with _pg_connect() as conn:
            with conn.cursor() as cur:
                cur.execute(_OVERAGE_ROWS_SELECT_SQL, (2 * CONFOUND_WINDOW_DAYS,))
                return cur.fetchall()
    except Exception as exc:  # noqa: BLE001 — outage, reported as such by caller
        sys.stderr.write(
            f"[daemon-cycle] confound signature: overage read failed — "
            f"{type(exc).__name__}: {str(exc)[:200]}\n"
        )
        return None


def alert_attribution_confound(*, now: datetime | None = None) -> None:
    """Emit one loop event per agent showing patches applied and the rate flat.

    Verdict on the row, both rates on the log line — the sibling detector's
    convention, and the only split the event table's columns can hold.
    """
    if not HAS_PG_LOOP_WRITE:
        return

    applied_rows = _fetch_applied_for_confound()
    overage_rows = _fetch_overage_rows()
    if applied_rows is None or overage_rows is None:
        sys.stderr.write(
            "[daemon-cycle] WARN: confound signature SKIPPED this cycle — read "
            "outage (applied-proposal or budget-overage read unavailable); this "
            "is NOT 'the rate did not move', and no event was emitted\n"
        )
        return

    for signature in find_confound_signatures(applied_rows, overage_rows, now=now):
        sys.stderr.write(
            f"[daemon-cycle] WARN: attribution confound — agent="
            f"{signature.agent} applied={signature.applied_count} patch(es) in "
            f"{CONFOUND_WINDOW_DAYS}d; budget-overage crossings per day "
            f"pre={signature.pre_rate:.3f} → post={signature.post_rate:.3f} "
            f"(no material reduction, threshold {CONFOUND_MATERIAL_DROP:.0%}); "
            "the overage row cannot name WHICH actor crossed the budget — an "
            "over-packed delegation and an undisciplined agent write the same "
            "row; DETECTION-ONLY — no gate, no transition, no status mutation\n"
        )
        _invoke_pg_helper(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    # Census class — the apply-timestamp surrogate lands every
                    # re-detection on the SAME (event_ts, agent, cause) row.
                    "event_ts": signature.event_ts.isoformat(),
                    "agent": signature.agent[:64],  # varchar(64) guard
                    "eval_result": CONFOUND_SIGNATURE_EVAL_RESULT,
                    "changes_added": 0,
                    "changes_removed": 0,
                    "rice": None,
                    "subject": None,
                },
            }
        )


# -- Per-channel weekly done_with_concerns share watch ----------------------
#
# The emitter-criterion incident stepped both writer channels' weekly DWC share
# within one deploy day on an unchanged workload, and nothing in the loop could
# see it: the post-apply watch is keyed per applied proposal / per agent, so a
# contract-text change affecting EVERY writer at once falls between its windows.
# This watch is channel-keyed instead — the same grain as the tracking query in
# the remediation plan.
#
# DETECTION-ONLY, and deliberately on its OWN eval_result token: the post-apply
# token is consumed by the regression gate, so reusing it would silently turn a
# channel observation into a proposal-application block.

DWC_SHARE_ALARM_EVAL_RESULT = "dwc-share-regression"  # VARCHAR(32) verdict
# Writer-emitted provenance only — synthesized channels are DWC by construction.
DWC_SHARE_WRITER_CHANNELS = ("structuredoutput-completion", "hook-input")
DWC_SHARE_TRAILING_WEEKS = 4
DWC_SHARE_RELATIVE_MULTIPLE = 2.0
DWC_SHARE_ABSOLUTE_FLOOR = 0.25
# Per-week denominator floor, playing the role
# POST_APPLY_REGRESSION_MIN_POST_OBSERVATIONS plays in the sibling watch: a
# 1-row channel-week is a rate artifact, not a regression.
DWC_SHARE_MIN_WEEK_OBSERVATIONS = 5
# Trailing mean below which the doubling term is meaningless — 2x a near-zero
# baseline fires on noise, so only the absolute term applies down there.
DWC_SHARE_RELATIVE_MIN_BASELINE = 0.03


class DwcShareAlarm(NamedTuple):
    """One writer channel's weekly done_with_concerns share crossing a trigger."""

    channel: str
    week_start: datetime  # ISO-Monday bucket — the dedup key
    share: float
    baseline: float  # trailing-window mean, 0.0 when no week met the floor
    total: int
    dwc: int
    trigger: str  # "relative", "absolute", or "relative+absolute"


def _week_start(moment: datetime) -> datetime:
    """ISO-Monday midnight bucket, matching the tracking query's date_trunc('week')."""
    midnight = moment.replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight - timedelta(days=midnight.weekday())


def find_dwc_share_alarms(
    rows: list[dict] | None,
    *,
    now: datetime | None = None,
) -> tuple[DwcShareAlarm, ...]:
    """Writer channels whose current-week DWC share broke out of its own trend.

    Args:
        rows: outcome row dicts (attribution_source, record_ts, result), the
            shape _pg_read_outcomes_since returns.
        now: instant inside the week under test (injected by tests).

    Trigger: current-week share >= DWC_SHARE_RELATIVE_MULTIPLE x the trailing
    4-week mean, OR >= DWC_SHARE_ABSOLUTE_FLOOR. Both terms are denominator-
    guarded — a week below DWC_SHARE_MIN_WEEK_OBSERVATIONS is excluded from the
    current test and from the baseline, and the relative term needs a baseline
    of at least DWC_SHARE_RELATIVE_MIN_BASELINE. A naive record_ts borrows the
    reference tzinfo; a row without one cannot be bucketed and is skipped.
    """
    if not rows:
        return ()

    reference = now or datetime.now(timezone.utc)
    current_week = _week_start(reference)
    totals: dict[tuple[str, datetime], int] = {}
    concerned: dict[tuple[str, datetime], int] = {}
    for row in rows:
        channel = (row.get("attribution_source") or "").strip()
        if channel not in DWC_SHARE_WRITER_CHANNELS:
            continue
        record_ts = row.get("record_ts")
        if not isinstance(record_ts, datetime):
            continue
        if record_ts.tzinfo is None and reference.tzinfo is not None:
            record_ts = record_ts.replace(tzinfo=reference.tzinfo)
        key = (channel, _week_start(record_ts))
        totals[key] = totals.get(key, 0) + 1
        if (row.get("result") or "") == "done_with_concerns":
            concerned[key] = concerned.get(key, 0) + 1

    found: list[DwcShareAlarm] = []
    for channel in DWC_SHARE_WRITER_CHANNELS:
        total = totals.get((channel, current_week), 0)
        if total < DWC_SHARE_MIN_WEEK_OBSERVATIONS:
            continue
        dwc = concerned.get((channel, current_week), 0)
        share = dwc / total
        trailing: list[float] = []
        for weeks_back in range(1, DWC_SHARE_TRAILING_WEEKS + 1):
            past = (channel, current_week - timedelta(weeks=weeks_back))
            past_total = totals.get(past, 0)
            if past_total < DWC_SHARE_MIN_WEEK_OBSERVATIONS:
                continue
            trailing.append(concerned.get(past, 0) / past_total)
        baseline = sum(trailing) / len(trailing) if trailing else 0.0
        fired = [
            name
            for name, hit in (
                (
                    "relative",
                    baseline >= DWC_SHARE_RELATIVE_MIN_BASELINE
                    and share >= baseline * DWC_SHARE_RELATIVE_MULTIPLE,
                ),
                ("absolute", share >= DWC_SHARE_ABSOLUTE_FLOOR),
            )
            if hit
        ]
        if not fired:
            continue
        found.append(
            DwcShareAlarm(
                channel,
                current_week,
                share,
                baseline,
                total,
                dwc,
                "+".join(fired),
            )
        )
    return tuple(found)


def alert_dwc_share_regression(*, now: datetime | None = None) -> None:
    """Emit one loop event per writer channel whose weekly DWC share broke out.

    The event table has no channel column, so the channel rides `agent` as
    `channel:<provenance>` — a NON-agent use of that column the monitor surface
    will render as written.

    Denominator caveat: _pg_read_outcomes_since excludes attribution failures and
    poisoned-window rows inside the PG helper, so this share is NOT expected to
    equal the raw core.outcomes tracking query's percentage. It is a relative /
    absolute breakout watch, not a reproduction of that band.
    """
    if not HAS_PG_LOOP_WRITE or not HAS_PG_OUTCOME_READ:
        return

    reference = now or datetime.now(timezone.utc)
    # Trailing window + the partial current week, plus one bucket of slack.
    span_days = (DWC_SHARE_TRAILING_WEEKS + 2) * 7
    try:
        rows = _pg_read_outcomes_since(reference.timestamp() - span_days * 86400)
    except Exception as exc:  # noqa: BLE001 — fail-OPEN: read error must not alert
        sys.stderr.write(
            f"[daemon-cycle] WARN: DWC-share watch SKIPPED — outcome read failed "
            f"({type(exc).__name__}: {str(exc)[:160]}); this is NOT 'the share is "
            "flat', and no event was emitted\n"
        )
        return

    for alarm in find_dwc_share_alarms(rows, now=reference):
        sys.stderr.write(
            f"[daemon-cycle] WARN: done_with_concerns share regression — channel="
            f"{alarm.channel} week={alarm.week_start.date()} "
            f"share={alarm.share:.1%} ({alarm.dwc}/{alarm.total}) vs trailing "
            f"{DWC_SHARE_TRAILING_WEEKS}-week mean {alarm.baseline:.1%} "
            f"(trigger={alarm.trigger}; thresholds "
            f"{DWC_SHARE_RELATIVE_MULTIPLE:g}x mean OR "
            f"{DWC_SHARE_ABSOLUTE_FLOOR:.0%} absolute); the emitter's result "
            "criterion or its contract text is the first place to look; "
            "DETECTION-ONLY — no gate, no transition, no status mutation\n"
        )
        _invoke_pg_helper(
            {
                "op": "write_autoagent_loop_event",
                "args": {
                    # Census class — the week-bucket surrogate lands every
                    # re-detection of that week on ONE (event_ts, agent, cause) row.
                    "event_ts": alarm.week_start.isoformat(),
                    "agent": f"channel:{alarm.channel}"[:64],  # varchar(64) guard
                    "eval_result": DWC_SHARE_ALARM_EVAL_RESULT,
                    "changes_added": 0,
                    "changes_removed": 0,
                    "rice": None,
                    "subject": None,
                },
            }
        )


# -- Per-agent grouping -----------------------------------------------------


def _group_patterns_by_agent(
    patterns: list[Pattern],
    *,
    agent_cap: int,
) -> list[tuple[str, list[Pattern]]]:
    """Group patterns by .agent → list of (agent, [patterns]), agent cap applied.

    Group order = each agent's first-appearance order (input is freq DESC, so the
    highest-frequency agent comes first — high-freq priority when agent_cap < passing
    agents). Within-group pattern order also preserves the input (freq DESC).

    Args:
        patterns: the power check's passing patterns (freq DESC).
        agent_cap: max passing agents to process (UNLIMITED_AGENTS = unlimited).

    Returns:
        list of (agent, patterns) tuples — at most agent_cap.
    """
    grouped: dict[str, list[Pattern]] = {}
    order: list[str] = []
    for p in patterns:
        if p.agent not in grouped:
            grouped[p.agent] = []
            order.append(p.agent)
        grouped[p.agent].append(p)
    capped = order if agent_cap >= UNLIMITED_AGENTS else order[:agent_cap]
    return [(agent, grouped[agent]) for agent in capped]


def _consolidated_pattern_label(agent: str, patterns: list[Pattern]) -> str:
    """Compute the consolidated proposal's pattern_label (schema/dedup/monitor compatible).

    - single pattern → that pattern's label as-is (preserve the simple case).
    - multiple patterns → "<agent> multi-signal consolidation (<distinct label join>)".
      distinct labels preserve input order (freq DESC), dedup, joined by ' / '.
      Truncated at 200 chars (PG column + monitor display protection).

    pattern_label is part of the dedup key (cycle_date, pattern_label,
    target_file), so one proposal per agent per cycle → key stable.
    """
    if not patterns:
        return f"{agent} multi-signal consolidation"
    # _remap_display_label is the SOLE display/persist mutation (D1): the persisted
    # pattern_label carries the accurate SOFT label when the pattern-1 FAIL literal
    # (EN+KO) is present, while Pattern.label itself stays FAIL for the anti-fossil
    # gates. Dedup keys on the RAW label so two FAIL-literal patterns collapse before
    # the single remap.
    if len(patterns) == 1:
        return _remap_display_label(patterns[0].label)
    seen: set[str] = set()
    distinct: list[str] = []
    for p in patterns:
        if p.label not in seen:
            seen.add(p.label)
            distinct.append(_remap_display_label(p.label))
    joined = " / ".join(distinct)
    label = f"{agent} multi-signal consolidation ({joined})"
    return label[:200]


# -- Top-level cycle --------------------------------------------------------


def _pg_import_degradation_lines() -> list[str]:
    """Loud degradation notices for any optional-PG import that failed at load.

    Returns one WARN line per failed optional import (empty list when both
    imported cleanly). Emitted once at run_cycle() start — the daemon's real
    entry — so a degraded PG layer is reported LOUDLY where it matters
    (Precondition Loud-Fail), while a bare CLI import of this module (which never
    calls run_cycle) stays silent per the CliExitContract clean-path contract.
    The captured exception carries the cause (e.g. missing psycopg) that the
    removed import-time stderr writes used to surface.
    """
    lines: list[str] = []
    if _PG_OUTCOME_IMPORT_EXC is not None:
        exc = _PG_OUTCOME_IMPORT_EXC
        lines.append(
            "[daemon-cycle] WARN: PG outcome/pattern read disabled (optional "
            f"dependency import failed): {type(exc).__name__}: {exc}\n"
        )
    if _PG_LOOP_IMPORT_EXC is not None:
        exc = _PG_LOOP_IMPORT_EXC
        lines.append(
            "[daemon-cycle] WARN: PG loop-event write disabled (optional "
            "dependency import failed; falling back to subprocess): "
            f"{type(exc).__name__}: {exc}\n"
        )
    return lines


# -- MANIFEST ingest and rotation (core.spawn_manifest) ----------------------

MANIFEST = SimpleNamespace(
    LOG_NAME="inject-scope-rules.manifest.log",
    # Spool name contract shared with hooks/inject-scope-rules.sh → INJECT_MANIFEST_SPOOL_SUFFIX_RE.
    SPOOL_SUFFIX_RE=re.compile(r"[0-9]{8}T[0-9]{6}Z\.[0-9]+\.spool"),
    # Lesson fields: the v1.0.1 hook's shape, still in upgrading installs' live logs.
    # Exposure fields (inject-scope-rules.sh → get_canary_exposure_fields): a form no column holds → no match.
    # Digit caps = COLUMN_MAX widths → int() never meets a run past its 4300-digit limit (Python ≥3.11).
    LINE_RE=re.compile(
        r"(?P<ts>\S+) \[inject-scope-rules\] MANIFEST agent_id=(?P<agent_id>\S+)"
        r"(?: session_id=(?P<session_id>\S+))? agent=(?P<agent>\S+)"
        r" ctx_bytes=(?P<ctx_bytes>[0-9]{1,10})(?: digest=\S+)?"
        r"(?: lessons=\S+ lesson_truncated=[0-9]+)?"
        r"(?: arm=(?P<arm>[01]|none) salt_id=(?P<salt_id>0|[1-9][0-9]{0,18}|none)"
        r" delivered=(?P<delivered>[01]) delivered_hash=(?P<delivered_hash>[0-9a-f]{64}|none))?"
        r" blocks=(?P<blocks>.*)"
    ),
    NONE_VALUE="none",
    UNKNOWN_ID="unknown",
    AGENT_TYPE_MAX_CHARS=64,
    # PostgreSQL column types: ctx_bytes INTEGER, salt_id BIGINT.
    COLUMN_MAX=SimpleNamespace(INTEGER=2**31 - 1, BIGINT=2**63 - 1),
    STORED_OFFSETS_SQL="SELECT line_offset FROM core.spawn_manifest WHERE spool = %(spool)s",
    # The migration adding arm, salt_id, delivered and delivered_hash.
    EXPOSURE_MIGRATION="20261009000000_add_spawn_manifest_arm_fields",
    # every open trial's stored delivered rows of another canary text, in one statement
    # three parallel arrays, one element per trial: agent (hook_path_safe_key form), commit, hash
    # IS DISTINCT FROM: a delivered row with no hash is another text's row, which <> would drop
    OTHER_HASH_ROWS_SQL=(
        "SELECT m.spool, m.line_offset, m.agent_id, m.agent_type, m.session_id, m.started_at, "
        "m.ctx_bytes, m.blocks, m.arm, m.salt_id, m.delivered, m.delivered_hash "
        "FROM core.spawn_manifest m JOIN unnest("
        "%(agents)s::text[], %(floors)s::timestamptz[], %(hashes)s::text[]"
        ") AS trial(agent, floor, text_sha256) ON m.agent_type = trial.agent "
        "WHERE m.delivered AND m.started_at >= trial.floor "
        "AND m.delivered_hash IS DISTINCT FROM trial.text_sha256 ORDER BY m.id"
    ),
)
MANIFEST_SPOOL_CLOSED_EVAL_RESULT = "manifest-spool-closed"

# Optional, not `str | None`: an install's CLT python3 3.9 cannot evaluate the union.
# arm, salt id, delivered, delivered hash — all None on a line predating the fields.
ManifestExposure = tuple[Optional[int], Optional[int], Optional[bool], Optional[str]]  # noqa: UP045


class ManifestRow(NamedTuple):
    """One MANIFEST line in core.spawn_manifest column order, the spool column excluded."""

    line_offset: int
    agent_id: str | None
    agent_type: str
    session_id: str | None
    started_at: datetime
    ctx_bytes: int
    blocks: str
    arm: int | None
    salt_id: int | None
    delivered: bool | None
    delivered_hash: str | None


class StoredManifestRow(NamedTuple):
    """A row read back from core.spawn_manifest, with the spool that names its line."""

    spool: str
    row: ManifestRow


class ManifestExposureAbsent(Exception):
    """core.spawn_manifest has no exposure columns: no stored row says what was delivered."""

    def __init__(self) -> None:
        super().__init__(
            "core.spawn_manifest has no exposure columns "
            f"(apply migration {MANIFEST.EXPOSURE_MIGRATION})"
        )


@dataclass
class ManifestSpoolClose:
    """One spool's final re-read, recorded at its unlink."""

    spool: str
    lines_read: int
    rows_present: int


@dataclass
class DeliveryBinding:
    """One ingest's open-A/A state for its delivered rows: read at the first, voided at most once."""

    agents_dir: Path
    is_read: bool = False
    roster: frozenset[str] = frozenset()  # roster agents in the hook_path_safe_key form
    latest: AaStart | None = None
    fault: str | None = None  # set → no row is bound this ingest
    is_voided: bool = False
    trials: dict[str, TrialBinding] = field(default_factory=dict)  # agent → its open live trial
    voided: set[str] = field(default_factory=set)  # trial keys voided this ingest


class TrialBinding(NamedTuple):
    """An open live trial as the ingest binds to it."""

    agent: str
    key: str
    pattern_id: int | None
    text_sha256: str | None
    committed_at: datetime  # the pre-registration's recorded_at
    started_at: datetime | None  # None = no start record readable


class SaltRows(NamedTuple):
    """One salt read: the A/A salt ids, and each decided live pre-registration's (agent, hash)."""

    aa_ids: frozenset[int]
    decided: dict[int, tuple[str, str | None]]


class TrialVoid(NamedTuple):
    """A trial-leg foreign-hash void, named by the delivered row that voids the trial."""

    key: str
    agent: str
    pattern_id: int | None
    text_sha256: str | None  # None = no hash the hook recorded
    spool: str
    line_offset: int


@dataclass
class ManifestIngest:
    """One cycle's ingest: ``status`` is ``ok`` or ``skipped:<reason>``."""

    status: str
    closed: list[ManifestSpoolClose] = field(default_factory=list)
    rotated_to: str | None = None


def get_manifest_log_path() -> Path:
    """The hook's live MANIFEST log under the install log root (hooks/hook-utils.sh → HOOK_LOG_DIR)."""
    return ga_paths.get_log_root() / MANIFEST.LOG_NAME


def get_manifest_ingest_lock_path(live_log: Path) -> Path:
    """The lock serializing ingests of one live log; beside it, so every install resolves it alike."""
    return live_log.with_name(f"{live_log.name}.ingest.lock")


def ingest_manifest_log(
    live_log: Path, *, now: datetime, agents_dir: Path = DEFAULT_AGENTS_DIR
) -> ManifestIngest:
    """Store every MANIFEST line in core.spawn_manifest and rotate the live log; never raises.

    Under the ingest lock: each pending spool — renamed by an earlier cycle, since a
    rename happens only under this lock — is re-read in one transaction and unlinked
    once that commit lands; with none left pending, the live log is renamed to a new
    contract-named spool and ingested, staying for the next cycle's re-read.
    Rename, never truncate: the hook appends with O_APPEND and no lock, and a rename keeps
    the inode, so a racing append lands in the spool for that re-read.
    (spool, line_offset) is the only position, so a crash at any step re-reads without
    a duplicate row. PG unreachable, a table-absent schema, an insert failure or a
    held lock → named WARN, every spool kept and the live log not renamed; the hook's
    backstop bounds the live log meanwhile. Each delivered row binds once, at the ingest
    that first stores it (bind_manifest_deliveries); an open live trial's stored rows are
    judged again at each trial stage (run_trial_stage).
    No config.toml in the code tree declaring that tree as its [paths].root → named WARN before
    any other check, whether or not the PG layer imports: no read, no lock file, no rename, no
    binding.
    """
    refusal = _get_install_refusal(_INSTALL_ROOT)
    if refusal is not None:
        return _skip_manifest_ingest(refusal)
    if not HAS_PG_LOOP_WRITE:
        return _skip_manifest_ingest("PG write layer unavailable")
    if not live_log.parent.is_dir():
        return ManifestIngest(status="skipped:no log root")
    new_spool = live_log.with_name(
        f"{live_log.name}.{now.astimezone(timezone.utc):%Y%m%dT%H%M%SZ}.{os.getpid()}.spool"
    )
    # Probe before the lock file is created → an unreachable install's log root stays untouched.
    try:
        name_rows = _pg_count_spawn_manifest(new_spool.name)
    except Exception as exc:  # noqa: BLE001 — psycopg and schema faults vary; named WARN below
        return _skip_manifest_ingest(
            f"PG unreachable or core.spawn_manifest absent: {_describe_fault(exc)}"
        )
    lock_path = get_manifest_ingest_lock_path(live_log)
    event_ts = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    try:
        lock = lock_path.open("a", encoding="utf-8")
    except OSError as exc:
        return _skip_manifest_ingest(f"ingest lock {lock_path} unusable: {exc}")
    with lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return _skip_manifest_ingest(f"{lock_path.name} held by another cycle")
        except OSError as exc:
            return _skip_manifest_ingest(f"ingest lock {lock_path} unusable: {exc}")
        # Released by the close below on every exit path, a crash included.
        return _ingest_manifest_under_lock(
            live_log,
            new_spool,
            is_name_free=name_rows == 0,
            event_ts=event_ts,
            binding=DeliveryBinding(agents_dir),
        )


def _skip_manifest_ingest(reason: str) -> ManifestIngest:
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest ingest skipped — {reason}; "
        "spools and the live log left as they were\n"
    )
    return ManifestIngest(status=f"skipped:{reason}")


def _ingest_manifest_under_lock(
    live_log: Path,
    new_spool: Path,
    *,
    is_name_free: bool,
    event_ts: str,
    binding: DeliveryBinding,
) -> ManifestIngest:
    ingest = ManifestIngest(status="ok")
    for spool in _find_manifest_spools(live_log):
        try:
            ingest.closed.append(_close_manifest_spool(spool, event_ts=event_ts, binding=binding))
        except Exception as exc:  # noqa: BLE001 — PG or filesystem fault; named WARN below
            ingest.status = f"skipped:spool {spool.name} kept"
            sys.stderr.write(
                f"[daemon-cycle] WARN: manifest ingest: spool {spool.name} kept, live log "
                f"not rotated — {_describe_fault(exc)}\n"
            )
            return ingest
    try:
        if not live_log.is_file() or live_log.stat().st_size == 0:
            return ingest
        if not is_name_free:
            ingest.status = f"skipped:spool name {new_spool.name} already ingested"
            sys.stderr.write(
                f"[daemon-cycle] WARN: manifest ingest: {new_spool.name} already holds "
                "rows — live log not rotated this cycle\n"
            )
            return ingest
        live_log.rename(new_spool)
    except OSError as exc:  # e.g. the hook backstop removed the live log
        ingest.status = f"skipped:rotation of {live_log.name} failed"
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest ingest: live log {live_log.name} not "
            f"rotated — stat or rename failed: {type(exc).__name__}: {exc}\n"
        )
        return ingest
    ingest.rotated_to = new_spool.name
    try:
        rows, _ = _get_manifest_rows(new_spool.read_bytes(), is_final=False)
        _pg_write_spawn_manifest(new_spool.name, rows)
    except Exception as exc:  # noqa: BLE001 — the next cycle's re-read retries it; named WARN
        ingest.status = f"skipped:spool {new_spool.name} kept"
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest ingest: spool {new_spool.name} kept for the next "
            f"cycle's re-read — {_describe_fault(exc)}\n"
        )
    else:
        # is_name_free proved the spool held no row → every row read here is new
        bind_manifest_deliveries(new_spool.name, rows, binding)
    return ingest


def _find_manifest_spools(live_log: Path) -> list[Path]:
    prefix = f"{live_log.name}."
    return sorted(
        path
        for path in live_log.parent.glob(f"{live_log.name}.*.spool")
        if MANIFEST.SPOOL_SUFFIX_RE.fullmatch(path.name.removeprefix(prefix))
    )


def _close_manifest_spool(
    spool: Path, *, event_ts: str, binding: DeliveryBinding
) -> ManifestSpoolClose:
    """Final re-read → commit → binding of the rows it added → unlink → the lines-read vs
    rows-present record."""
    rows, lines_read = _get_manifest_rows(spool.read_bytes(), is_final=True)
    unstored = _get_unstored_deliveries(spool.name, rows)
    rows_present = _pg_write_spawn_manifest(spool.name, rows)
    bind_manifest_deliveries(spool.name, unstored, binding)
    spool.unlink()
    close = ManifestSpoolClose(spool=spool.name, lines_read=lines_read, rows_present=rows_present)
    lines_without_row = _get_lines_without_row(close)
    if lines_without_row:
        sys.stderr.write(
            f"[daemon-cycle] WARN: manifest spool {spool.name} closed with "
            f"{lines_without_row} line(s) without a row (unparseable)\n"
        )
    _invoke_pg_helper(
        {
            "op": "write_autoagent_loop_event",
            "args": {
                "event_ts": event_ts,
                "agent": "daemon-cycle",
                "eval_result": MANIFEST_SPOOL_CLOSED_EVAL_RESULT,
                # Read as rule-line changes by the monitor → spool counts stay off.
                "changes_added": 0,
                "changes_removed": 0,
                "rice": None,
                "subject": spool.name,
                "lines_read": lines_read,
                "lines_without_row": lines_without_row,
            },
        }
    )
    return close


def _get_lines_without_row(close: ManifestSpoolClose) -> int:
    return max(0, close.lines_read - close.rows_present)


def _get_unstored_deliveries(spool: str, rows: list[ManifestRow]) -> list[ManifestRow]:
    """Delivered rows the database does not hold yet — a re-read binds only these. Raises on a
    PG fault, so the spool is kept."""
    delivered = [row for row in rows if row.delivered]
    if not delivered:
        return []
    stored = _read_stored_manifest_offsets(spool)
    return [row for row in delivered if row.line_offset not in stored]


def bind_manifest_deliveries(
    spool: str, rows: list[ManifestRow], binding: DeliveryBinding
) -> None:
    """Bind each delivered row to a trial (plan → Read-side binding); never raises.

    - A row of an agent with an open live trial, started at or after its pre-registration's
      commit: the trial's canary hash binds — filed at the start when started at or after the
      start record's second, else in no arm; a racing row is neither bound nor foreign; any
      other hash voids the trial through its <live trial key>:decision row and the file is
      removed — once per trial and ingest; a void the ledger does not take is not held: that
      cycle's trial stage reads the stored row again (run_trial_stage).
    - Any other roster row started in the open A/A's window binds to it: a delivered hash other
      than the A/A text's voids the A/A, whatever salt the row carries.
    - Any other row is a delivery with no open trial: its unbound row, a named WARN, and its
      agent's canary file removed unless the agent has an open trial — no racing row gets any.
    - A racing row: its salt names an aa-start or aa-restart row and its hash is the A/A text's,
      or its salt names a decided live pre-registration of its own agent and its hash is that
      pre-registration's canary hash.
    - The open state unreadable → no row bound, a named WARN with the count; on the A/A leg and
      the no-trial branch those rows are never bound later — an open live trial's are judged
      from the store at that cycle's trial stage (run_trial_stage).
    - The salt rows unreadable → the rows the racing predicate judges (a trial row of another
      hash, a row bound to no open trial or A/A) stay unbound, a named WARN with the count: no
      trial voided, no file removed; trial-hash and A/A rows still bind. A row bound to no open
      trial or A/A is never bound later; a trial row of another hash is judged from the store
      at that cycle's trial stage.
    """
    delivered = [row for row in rows if row.delivered]
    if not delivered:
        return
    _read_binding_state(binding)
    if binding.fault is not None:
        _warn_unbound(spool, len(delivered), binding.fault)
        return
    in_trial = [row for row in delivered if _get_row_trial(row, binding) is not None]
    trial_offsets = {row.line_offset for row in in_trial}
    outside = [
        row
        for row in delivered
        if row.line_offset not in trial_offsets and not _bind_to_open_aa(row, binding)
    ]
    foreign = [row for row in in_trial if not _is_trial_hash(row, binding)]
    _log_trial_filing(spool, [row for row in in_trial if row not in foreign], binding)
    _bind_unjudged(spool, UnjudgedRows(foreign, outside), binding)


def _read_binding_state(binding: DeliveryBinding) -> None:
    if binding.is_read:
        return
    binding.is_read = True
    binding.roster = frozenset(
        CANARY.UNSAFE_KEY.sub("", agent) for agent in _agent_roster(binding.agents_dir)
    )
    try:
        binding.latest = _read_open_aa_start()
    except AaStateUnreadable as exc:
        binding.fault = f"open A/A state unreadable: {exc}"
        return
    try:
        binding.trials = _read_trial_bindings()
    except Exception as exc:  # noqa: BLE001 — any read fault leaves the rows unbound, named
        binding.fault = f"open trial state unreadable: {_describe_fault(exc)}"


def _read_trial_bindings() -> dict[str, TrialBinding]:
    """Agent (hook_path_safe_key form) → its open live trial, the latest when several; raises on a
    PG fault."""
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(LIVE_TRIAL.BINDING_SQL, (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION,))
        rows = cur.fetchall()
    return _get_trial_bindings(
        TrialBinding(
            agent, key, pattern_id, text_sha256, committed_at, _get_start_instant(started_at)
        )
        for agent, key, pattern_id, text_sha256, committed_at, started_at in rows
    )


def _get_trial_bindings(trials: Iterable[TrialBinding]) -> dict[str, TrialBinding]:
    """The one mapping rule of the ingest and the trial stage: agent (hook_path_safe_key form) →
    its open live trial; trials given in id order → the latest when several."""
    return {CANARY.UNSAFE_KEY.sub("", trial.agent): trial for trial in trials}


def _get_start_instant(value: str | None) -> datetime | None:
    """The start record's started_at; unreadable → None, so no row is filed at a guessed start."""
    try:
        return datetime.fromisoformat(value) if isinstance(value, str) else None
    except ValueError:
        return None


def _get_row_trial(row: ManifestRow, binding: DeliveryBinding) -> TrialBinding | None:
    """The agent's open trial when the row started at or after its commit's second."""
    trial = binding.trials.get(row.agent_type)
    if trial is None or row.started_at < _get_trial_floor(trial):
        return None
    return trial


def _get_trial_floor(trial: TrialBinding) -> datetime:
    """The commit's second: a MANIFEST started_at carries whole seconds, recorded_at finer."""
    return trial.committed_at.replace(microsecond=0)


def _is_trial_hash(row: ManifestRow, binding: DeliveryBinding) -> bool:
    return row.delivered_hash == binding.trials[row.agent_type].text_sha256


def _log_trial_filing(spool: str, rows: list[ManifestRow], binding: DeliveryBinding) -> None:
    """One INFO line per trial: its rows bound, and how many are filed at its start."""
    by_trial: dict[str, list[ManifestRow]] = defaultdict(list)
    for row in rows:
        by_trial[row.agent_type].append(row)
    for agent, bound in by_trial.items():
        trial = binding.trials[agent]
        start = trial.started_at.replace(microsecond=0) if trial.started_at else None
        filed = sum(1 for row in bound if start is not None and row.started_at >= start)
        sys.stderr.write(
            f"[daemon-cycle] INFO: manifest binding — trial {trial.key}: {len(bound)} delivered "
            f"row(s) of {spool} bound, {filed} filed at its start, {len(bound) - filed} in no arm\n"
        )


class UnjudgedRows(NamedTuple):
    """An ingest's delivered rows the racing predicate judges."""

    foreign: list[ManifestRow]  # in an open trial, another hash than the trial's
    outside: list[ManifestRow]  # bound to no open trial or A/A


def _bind_unjudged(spool: str, unjudged: UnjudgedRows, binding: DeliveryBinding) -> None:
    """The rows the racing predicate judges: one salt read; a fault leaves them unbound, named."""
    foreign, outside = unjudged
    rows = foreign + outside
    if not rows:
        return
    try:
        salts = _read_salt_rows(frozenset(row.salt_id for row in rows if row.salt_id is not None))
    except Exception as exc:  # noqa: BLE001 — any read fault leaves the rows unbound, named
        _warn_unbound(spool, len(rows), f"salt rows unreadable: {_describe_fault(exc)}")
        return
    for row in foreign:
        if not _is_racing_row(row, salts):
            _void_trial_row(spool, row, binding)
    for row in outside:
        if not _is_racing_row(row, salts):
            _bind_outside_window(spool, row, binding)


def _is_racing_row(row: ManifestRow, salts: SaltRows) -> bool:
    if row.salt_id in salts.aa_ids:
        return row.delivered_hash == _get_text_sha256(CANARY.AA_TEXT)
    decided = salts.decided.get(row.salt_id) if row.salt_id is not None else None
    return decided == (row.agent_type, row.delivered_hash)


def _bind_to_open_aa(row: ManifestRow, binding: DeliveryBinding) -> bool:
    """True = the row binds to the open A/A; the first foreign hash voids it."""
    latest = binding.latest
    if latest is None or row.agent_type not in binding.roster:
        return False
    # started_at is whole seconds → floored start keeps a first-second delivery in the window
    if row.started_at < latest.window_start.replace(microsecond=0):
        return False
    if row.delivered_hash != _get_text_sha256(CANARY.AA_TEXT) and not binding.is_voided:
        binding.is_voided = True
        _void_aa(latest, row.agent_type, row.delivered_hash)
    return True


def _bind_outside_window(spool: str, row: ManifestRow, binding: DeliveryBinding) -> None:
    """A delivery with no open trial: its unbound row and WARN; the file removed unless the agent
    has an open trial, which owns it."""
    _write_unbound_delivery(spool, row)
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest binding — {row.agent_type} canary delivered with no "
        f"open trial ({spool} line {row.line_offset}, salt_id={row.salt_id}, "
        f"delivered_hash={row.delivered_hash})\n"
    )
    if row.agent_type not in binding.trials:
        _delete_canaries(
            [_get_canary_path(row.agent_type)], "delivered with no open trial", STAGE_AREA.BINDING
        )


def _void_trial_row(spool: str, row: ManifestRow, binding: DeliveryBinding) -> None:
    """The trial's first foreign row voids it and removes its file whether or not the row lands;
    a later one binds silently."""
    trial = binding.trials[row.agent_type]
    if trial.key in binding.voided:
        return
    binding.voided.add(trial.key)
    void = TrialVoid(
        trial.key, trial.agent, trial.pattern_id, row.delivered_hash, spool, row.line_offset
    )
    _write_trial_void(void, STAGE_AREA.BINDING)
    _delete_canaries(
        [_get_canary_path(trial.agent)], f"trial {trial.key} voided", STAGE_AREA.BINDING
    )


def _write_trial_void(void: TrialVoid, area: str) -> None:
    """Its <live trial key>:decision row; a void the ledger did not take WARNs and is not held —
    the next trial stage reads the stored row again."""
    detail = {"reason": CANARY.VOID_REASON, "agent": void.agent, "text_sha256": void.text_sha256}
    try:
        landed = _write_live_decision(void.key, void.agent, void.pattern_id, {"void": detail})
    except Exception as exc:  # noqa: BLE001 — a record fault, never a failed cycle
        sys.stderr.write(
            f"[daemon-cycle] WARN: {area} — trial {void.key} void not recorded: "
            f"{_get_void_cause(void)}): "
            f"{_describe_fault(exc)}; not held — the next trial stage reads its stored row "
            "again; no canary is written or renewed for that trial at this cycle's trial stage\n"
        )
        return
    _log_trial_void(void, area, landed)


def _get_void_cause(void: TrialVoid) -> str:
    label = void.text_sha256 or "(unrecorded)"
    return (
        f"{void.agent}'s canary text {label} is not the pre-registered one "
        f"({void.spool} line {void.line_offset}"
    )


def _log_trial_void(void: TrialVoid, area: str, landed: int) -> None:
    if landed == 1:
        sys.stderr.write(
            f"[daemon-cycle] WARN: {area} — trial {void.key} voided: {_get_void_cause(void)}, "
            f"{void.key}:decision)\n"
        )
    else:
        sys.stderr.write(
            f"[daemon-cycle] INFO: {area} — trial {void.key}: no foreign-hash void written "
            f"({_DECISION_UNLANDED})\n"
        )


def _write_unbound_delivery(spool: str, row: ManifestRow) -> None:
    """The ledger row the doctor reads for a delivery bound to no trial; keyed by its spool line,
    so a re-read adds none."""
    event = TRIAL_LEDGER.EVENT.CANARY_UNBOUND_DELIVERY
    payload = {
        "agent": row.agent_type,
        "spool": spool,
        "line_offset": row.line_offset,
        "salt_id": row.salt_id,
        "delivered_hash": row.delivered_hash,
    }
    _write_aa_row(event, payload, f"{event}:{spool}:{row.line_offset}", agent=row.agent_type)


def _warn_unbound(spool: str, count: int, cause: str) -> None:
    sys.stderr.write(
        f"[daemon-cycle] WARN: manifest binding — {cause}; {count} delivered row(s) of {spool} "
        "left unbound\n"
    )


def _get_manifest_rows(data: bytes, *, is_final: bool) -> tuple[list[ManifestRow], int]:
    """Spool bytes → (rows, lines read); line_offset = the 0-based line ordinal.

    An unterminated last line may still be mid-append, so only the final re-read takes it.
    """
    lines = data.split(b"\n")
    tail = lines.pop()
    if is_final and tail:
        lines.append(tail)
    rows = [
        row
        for offset, raw in enumerate(lines)
        if (row := _get_manifest_row(offset, raw.decode("utf-8", "replace"))) is not None
    ]
    return rows, len(lines)


def _get_manifest_row(offset: int, line: str) -> ManifestRow | None:
    match = MANIFEST.LINE_RE.fullmatch(line)
    # NUL: psycopg refuses it in a text field → the spool's insert fails every cycle.
    if match is None or "\x00" in line:
        return None
    try:
        started_at = datetime.strptime(match["ts"], "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc
        )
    except ValueError:
        return None
    ctx_bytes = int(match["ctx_bytes"])
    agent_type = match["agent"]
    exposure = _get_manifest_exposure(match)
    if not _is_manifest_row_insertable(ctx_bytes, agent_type, exposure[1]):
        return None
    return ManifestRow(
        offset,
        _get_manifest_id(match["agent_id"]),
        agent_type,
        _get_manifest_id(match["session_id"]),
        started_at,
        ctx_bytes,
        match["blocks"],
        *exposure,
    )


def _is_manifest_row_insertable(ctx_bytes: int, agent_type: str, salt_id: int | None) -> bool:
    # Over a spawn_manifest column bound → uninsertable → no row, not a stuck spool.
    return (
        ctx_bytes <= MANIFEST.COLUMN_MAX.INTEGER
        and len(agent_type) <= MANIFEST.AGENT_TYPE_MAX_CHARS
        and (salt_id is None or salt_id <= MANIFEST.COLUMN_MAX.BIGINT)
    )


def _get_manifest_id(value: str | None) -> str | None:
    return None if value in (None, MANIFEST.UNKNOWN_ID) else value


def _get_manifest_exposure(match: re.Match[str]) -> ManifestExposure:
    if match["delivered"] is None:
        return (None, None, None, None)
    return (
        _get_manifest_number(match["arm"]),
        _get_manifest_number(match["salt_id"]),
        match["delivered"] == "1",
        None if match["delivered_hash"] == MANIFEST.NONE_VALUE else match["delivered_hash"],
    )


def _get_manifest_number(value: str) -> int | None:
    return None if value == MANIFEST.NONE_VALUE else int(value)


def _read_stored_manifest_offsets(spool: str) -> frozenset[int]:
    """The line offsets core.spawn_manifest already holds for one spool. Raises on a PG fault."""
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(MANIFEST.STORED_OFFSETS_SQL, {"spool": spool})
        return frozenset(offset for (offset,) in cur.fetchall())


def _read_salt_rows(salt_ids: frozenset[int]) -> SaltRows:
    """The given salt ids naming an aa-start or aa-restart row, and those naming a decided live
    pre-registration with its agent (hook_path_safe_key form) and canary hash. Raises on a PG
    fault."""
    if not salt_ids:
        return SaltRows(frozenset(), {})
    events = TRIAL_LEDGER.EVENT
    params = {
        "events": [events.AA_START, events.AA_RESTART, events.LIVE_PREREGISTRATION],
        "ids": sorted(salt_ids),
    }
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(AA.SQL.SALT_ROWS, params)
        rows = cur.fetchall()
    aa_ids = frozenset(row_id for row_id, event, *_ in rows if event != events.LIVE_PREREGISTRATION)
    decided = {
        row_id: (CANARY.UNSAFE_KEY.sub("", agent), text_sha256)
        for row_id, event, agent, text_sha256, is_decided in rows
        if event == events.LIVE_PREREGISTRATION and is_decided
    }
    return SaltRows(aa_ids, decided)


def _read_other_hash_rows(trials: Mapping[str, TrialBinding]) -> list[StoredManifestRow]:
    """Each mapped agent's stored delivered rows from its trial's commit second whose hash is not
    that trial's canary hash — a row with no hash included — in id order.

    Raises ManifestExposureAbsent on a schema without the exposure columns, never an empty
    result: 'no row' there would read as 'no other text delivered'. Raises on any other PG fault.
    """
    agents = sorted(trials)
    params = {
        "agents": agents,
        "floors": [_get_trial_floor(trials[agent]) for agent in agents],
        "hashes": [trials[agent].text_sha256 for agent in agents],
    }
    try:
        with _pg_connect() as conn, conn.cursor() as cur:
            cur.execute(MANIFEST.OTHER_HASH_ROWS_SQL, params)
            rows = cur.fetchall()
    except Exception as exc:
        if getattr(exc, "sqlstate", None) != AA.UNDEFINED_COLUMN_SQLSTATE:
            raise
        raise ManifestExposureAbsent from exc
    return [StoredManifestRow(spool, ManifestRow(*columns)) for spool, *columns in rows]


def run_cycle(
    *,
    limit: int = DEFAULT_PATTERN_LIMIT,
    log_path: Path = DEFAULT_LEARNING_LOG,
    agents_dir: Path = DEFAULT_AGENTS_DIR,
    skip_haiku: bool = False,
    skip_pre_verify: bool = False,
    skip_loop_emit: bool = False,
) -> CycleReport:
    """One daemon cycle — intake, power check, generation, gates and report.

    Only a power-passing pattern reaches generation: any other verdict parks it for
    this cycle, counted and re-checked next cycle; a floor-failing keyed pattern gets
    no verdict, so it is not counted but skipped by name (N49's stale-pattern-skip).
    _run_generation_loop runs the
    per-agent flow — pattern → patch proposal → classification → pre-verify as a
    compliance filter → safety routing; a verified non-safety candidate gets its live
    pre-registration payload, and the floor terminalizes every other auto candidate.

    A writing cycle calls the apply for each won trial's still-pending row after the
    stages and ahead of generation (run_graduation_stage). The agent of a called row gets
    no generator call that cycle, whatever the call's outcome — its intake was read before
    the apply; its generation resumes at the first writing cycle whose stage makes no call
    for it and whose one-running-trial gate finds no held trial.

    A writing cycle (skip_loop_emit False) from a code tree that is not its install
    raises InstallRefusedError before any stage, reads included.

    The trial, shadow and A/A stages are each contained: a raise is a named WARN under its
    stage area and the stages after it still run; a trial-stage raise hands the looks no
    trial. Graduation is not: a raise there ends the cycle ahead of generation, so no agent
    whose row an apply may have reached gets a generator call.

    Returns the in-memory CycleReport. Caller decides where to persist it.
    """
    if not skip_loop_emit:
        refusal = _get_install_refusal(_INSTALL_ROOT)
        if refusal is not None:
            raise InstallRefusedError(refusal)
    now = datetime.now(timezone.utc)
    # Optional-PG import degradation — surfaced LOUDLY once at daemon-cycle start
    # (Precondition Loud-Fail). The import-time stderr writes were removed so a
    # bare CLI import of this module stays silent; run_cycle() is the daemon's
    # real entry, so a degraded PG layer is reported here, before the first PG op.
    for _warn_line in _pg_import_degradation_lines():
        sys.stderr.write(_warn_line)
    agent_cap = _resolve_agent_limit(limit)
    report = CycleReport(
        cycle_date=now.strftime("%Y-%m-%d"),
        generated_at=now.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        patterns_processed=0,
        cost_guard={
            # Per-target: 1 Haiku call per agent → max_haiku_calls = agent cap.
            # Informational only (not a gate).
            "max_haiku_calls": agent_cap,
            "agent_cap": agent_cap,
            "worker_max_budget_usd_per_call": WORKER_MAX_BUDGET_USD,
            "pre_verify_max_budget_usd_per_call": PRE_VERIFY_MAX_BUDGET_USD,
            "skip_haiku": str(skip_haiku),
            "skip_pre_verify": str(skip_pre_verify),
        },
    )

    # Ahead of every metric read, so this cycle's reads see every spawn the hook logged.
    if skip_loop_emit:
        sys.stderr.write(
            "[daemon-cycle] INFO: manifest ingest skipped — no-write mode (skip_loop_emit)\n"
        )
    else:
        report.manifest_ingest = ingest_manifest_log(
            get_manifest_log_path(), now=now, agents_dir=agents_dir
        )

    # per-TARGET (agent) flow: 1) read all user-pending patterns (agent cap applies
    # to agents, not patterns, so no slicing here) → 2) power check → 3) group its
    # passes (freq DESC) by .agent → 4) agent cap on passing agents → 5) one
    # consolidated multi-hunk proposal per agent.
    # Discharge first: a pattern whose patch already landed must not seed this
    # cycle's intake. One untruncated pattern read serves the discharge's intake
    # check and the regression gate's coverage question.
    pattern_rows_by_agent = get_pattern_rows_by_agent()
    discharge_applied_patterns(
        _fetch_applied_for_discharge(),
        pattern_rows_by_agent,
        live=not skip_loop_emit,
    )
    regression_gate = build_regression_gate_report(pattern_rows_by_agent)
    patterns = read_user_pending_patterns(
        log_path, UNLIMITED_AGENTS, agents_dir=agents_dir, live=not skip_loop_emit
    )
    report.patterns_processed = len(patterns)
    power = check_pattern_power(patterns, skip_loop_emit=skip_loop_emit)
    report.power_check = power.counts
    agent_groups = _group_patterns_by_agent(
        [power_pass.pattern for power_pass in power.passes], agent_cap=agent_cap
    )
    if not skip_loop_emit:  # no-write mode (--dry-run) writes no ledger row
        # the trial stage ahead of the looks → a trial takes one only when that stage judged it
        judged_trials = _run_contained_stage(
            STAGE_AREA.TRIAL,
            lambda: run_trial_stage(),
            frozenset[str](),
            "no trial takes a look this cycle",
        )
        _run_post_trial_stages(power, report, agents_dir, judged_trials)
        # the intake above was read before the apply → a called row's agent sits this cycle out
        agent_groups = _drop_graduating_agents(agent_groups, run_graduation_stage())

    # T3 corpus/compliance telemetry — DETECTION-ONLY, fired ONCE per cycle.
    # Fully wrapped: any failure is swallowed so it can NEVER block or raise into
    # the cycle (established fail-soft policy). Skipped under skip_loop_emit
    # (no-PG-write / unit-test mode) like the other observation emits below.
    if not skip_loop_emit:
        try:
            corpus_signal = audit_corpus_size(
                rules_dir=DEFAULT_RULES_DIR,
                global_rules_file=GLOBAL_RULES_FILE,
                agents_dir=DEFAULT_AGENTS_DIR,
            )
        except Exception as exc:  # noqa: BLE001 — telemetry must never break the cycle
            sys.stderr.write(
                "[daemon-cycle] WARN: audit_corpus_size raised — corpus telemetry "
                f"lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        else:
            # Sink status is BRANCHED on, not absorbed: a False routes the loss
            # through record_sink_degradation (named WARN + named channel) and the
            # cycle continues.
            emit_corpus_audit(corpus_signal, report.cycle_date)

    _run_generation_loop(
        report,
        agent_groups,
        GenerationRun(
            regression_gate=regression_gate,
            agents_dir=agents_dir,
            skip_haiku=skip_haiku,
            skip_pre_verify=skip_pre_verify,
            skip_loop_emit=skip_loop_emit,
            power=power,
        ),
    )

    # Just before cycle end, UPSERT the loop_event row directly to PG.
    # skip_loop_emit=True → block the PG call in unit-test / preflight paths.
    # patches=[] (patterns_processed=0) → _aggregate_loop_events returns [] → no-op.
    if not skip_loop_emit:
        try:
            create_cycle_verdicts(report)
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip; walk reads stored rows
            sys.stderr.write(
                "[daemon-cycle] WARN: create_cycle_verdicts raised — verdict not stored: "
                f"{_describe_fault(exc)}\n"
            )
        try:
            alert_all_reject_streak(report)
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            sys.stderr.write(
                "[daemon-cycle] WARN: alert_all_reject_streak raised — alert "
                f"lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        # Loud-Fail compliance: a systemic zero-output regression must NOT exit
        # clean. is_systemic_regression keeps the quiet-night discriminator
        # (patches=[] → ok), so only a real regression flips the status →
        # _main returns ExitCode.CYCLE_REGRESSION.
        try:
            if is_systemic_regression(report):
                report.cycle_status = "regression"
                sys.stderr.write(
                    "[daemon-cycle] CRIT: systemic zero-output regression — this "
                    "cycle ingested input and rejected ALL of it, with a "
                    "corroborating crit (all-reject streak >= "
                    f"{ALL_REJECT_ALERT_THRESHOLD} OR days-since-applied > "
                    f"{DAYS_SINCE_APPLIED_CRIT_THRESHOLD}); cycle marked "
                    "'regression' → non-clean exit\n"
                )
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            sys.stderr.write(
                "[daemon-cycle] WARN: is_systemic_regression raised — regression "
                f"status not set: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        # C1 post-apply regression watch — DETECTION-ONLY sibling of the
        # systemic check above: same next-cycle observability family, opposite
        # target (this one watches proposals that DID land). Emits its own
        # loop events, so it rides the same skip_loop_emit gate.
        try:
            alert_post_apply_regression()
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            sys.stderr.write(
                "[daemon-cycle] WARN: alert_post_apply_regression raised — "
                f"watch lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        # Second-order sibling: the regression watch above asks whether a landed
        # patch made things worse; this one asks whether it changed anything at
        # all on the signal that drove it.
        try:
            alert_attribution_confound()
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            sys.stderr.write(
                "[daemon-cycle] WARN: alert_attribution_confound raised — "
                f"signature lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        # Third sibling, channel-keyed rather than proposal-keyed: a contract-text
        # change moves every writer at once, which the per-proposal windows above
        # cannot see.
        try:
            alert_dwc_share_regression()
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            sys.stderr.write(
                "[daemon-cycle] WARN: alert_dwc_share_regression raised — "
                f"watch lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )
        try:
            emit_loop_events(report)
        except Exception as exc:  # noqa: BLE001 — fail-loud-and-skip
            # Return the cycle result to the caller normally — an emit failure is
            # only observation loss, not the report/apply stage's responsibility.
            sys.stderr.write(
                "[daemon-cycle] WARN: emit_loop_events raised — observation lost: "
                f"{type(exc).__name__}: {str(exc)[:160]}\n"
            )

    # Derive the cost-guard state from the aggregate per-patch failure classes so
    # the serialized cost_guard carries an explicit 'state' (_pg_push reads it as
    # explicit_state). An auth-failure night → 'infra_fault' (NOT a spending warn).
    report.cost_guard["state"] = derive_cost_guard_state(report)

    return report


def _run_post_trial_stages(
    power: PowerResult,
    report: CycleReport,
    agents_dir: Path,
    judged_trials: frozenset[str],
) -> None:
    """The shadow and A/A stages, each contained, around the decided-proposal update."""
    _run_contained_stage(
        STAGE_AREA.SHADOW,
        lambda: run_shadow_stage(power, report.cycle_date, judged_trials),
        None,
        "the cycle runs on to the A/A stage",
    )
    # after every decision writer, before graduation, generation and the push
    update_decided_trial_proposals()
    _run_contained_stage(
        STAGE_AREA.AA,
        lambda: run_aa_stage(
            report.cycle_date,
            manifest_ingest=report.manifest_ingest,
            agents_dir=agents_dir,
        ),
        None,
        "the cycle runs on to graduation",
    )


class GenerationRun(NamedTuple):
    """One cycle's generation settings, shared by every agent group."""

    regression_gate: RegressionGateReport
    agents_dir: Path
    skip_haiku: bool
    skip_pre_verify: bool
    skip_loop_emit: bool
    power: PowerResult | None = None  # the passes a candidate's pre-registration is sized on


_StageResult = TypeVar("_StageResult")


def _run_contained_stage(
    area: str, stage: Callable[[], _StageResult], fallback: _StageResult, scope: str
) -> _StageResult:
    """One run_cycle stage: a raise → named WARN under `area`, `fallback` returned."""
    try:
        return stage()
    except Exception as exc:  # noqa: BLE001 — a stage fault never ends the cycle before the next
        _warn_stage(area, f"the stage raised: {_describe_fault(exc)}", scope)
        return fallback


def _run_generation_loop(
    report: CycleReport,
    agent_groups: list[tuple[str, list[Pattern]]],
    run: GenerationRun,
) -> None:
    """Per-agent generation loop — gates, then one routed row per agent.

    Appends each row to ``report.patches``. The promotion tier is a label only; a
    candidate bound to a live pre-registration stays pending auto, and
    resolve_floor_terminalization terminalizes every other auto candidate.
    """
    seen_targets: set[str] = set()
    preregistration = _get_preregistration_source(run)
    # PG gates in full-real mode only — skipped under skip_haiku and skip_loop_emit (test/preflight)
    if not run.skip_haiku and not run.skip_loop_emit:
        agent_groups = _drop_trial_held_agents(agent_groups)
    for agent, agent_patterns in agent_groups:
        if not run.skip_haiku and not run.skip_loop_emit:
            agent_patterns = _drop_gated_patterns(agent, agent_patterns, run.regression_gate)
            if not agent_patterns:
                continue
        report.patches.append(
            build_patch_result(
                agent,
                agent_patterns,
                cycle_date=report.cycle_date,
                agents_dir=run.agents_dir,
                seen_targets=seen_targets,
                skip_haiku=run.skip_haiku,
                skip_pre_verify=run.skip_pre_verify,
                skip_loop_emit=run.skip_loop_emit,
                preregistration=preregistration,
            )
        )


def _get_preregistration_source(run: GenerationRun) -> PreregistrationSource | None:
    """The cycle's power with its unread roster read; None when no windows were judged."""
    if run.power is None or run.power.windows is None:
        return None
    read = RosterSpawnRead(run.agents_dir, run.power.windows, get_tool_budget(os.environ))
    return PreregistrationSource(run.power, read)


def _drop_trial_held_agents(
    agent_groups: list[tuple[str, list[Pattern]]],
) -> list[tuple[str, list[Pattern]]]:
    """One-running-trial gate — no generator call for an agent holding a held live trial.

    Held = open, or won with its proposal row still pending. Reads the held trials once per
    cycle. A read fault holds every agent this cycle (named WARN; the cycle continues). No PG
    layer → nothing readable, so no hold.
    """
    if not agent_groups or not HAS_PG_LOOP_WRITE:
        return agent_groups
    try:
        held_trials = _pg_read_held_trials()
    except Exception as exc:  # noqa: BLE001 — a read fault holds generation, never the cycle
        sys.stderr.write(
            "[daemon-cycle] WARN: one-running-trial gate — held live trials unreadable: "
            f"{_describe_fault(exc)} — no generator call this cycle\n"
        )
        return []
    for agent, _ in agent_groups:
        if agent in held_trials:
            sys.stderr.write(
                f"[daemon-cycle] INFO: one-running-trial gate — agent={agent} holds a live "
                "trial, open or won with its row pending (proposal ids "
                f"{held_trials[agent]}) — no generator call this cycle\n"
            )
    return [group for group in agent_groups if group[0] not in held_trials]


def _drop_graduating_agents(
    agent_groups: list[tuple[str, list[Pattern]]], graduating_agents: frozenset[str]
) -> list[tuple[str, list[Pattern]]]:
    """No generator call this cycle for an agent whose graduation apply the cycle called."""
    for agent, _ in agent_groups:
        if agent in graduating_agents:
            sys.stderr.write(
                f"[daemon-cycle] INFO: graduation — agent={agent}: apply called this cycle "
                "— no generator call this cycle\n"
            )
    return [group for group in agent_groups if group[0] not in graduating_agents]


def run_graduation_stage() -> frozenset[str]:
    """Graduation — one apply call for each won trial whose proposal row is still pending.

    Derived every writing cycle from stored rows: the win row is the decision, the apply its
    effect. A row still pending after its call → a named WARN, whatever the exit; the next
    writing cycle calls again, and the apply path's stale drain ends a diff that never lands.
    A win whose A/A start is invalidated since gets no call, with a named WARN — the trial
    decision step ends its row unadjudicated; that read faulting → named WARN, no call at all.

    Returns the agents of the rows it called the apply for, whatever each call's outcome:
    run_cycle makes no generator call for them this cycle.
    """
    won_agents = _get_graduating_agents(_read_won_pending_agents("no apply call this cycle"))
    if not won_agents:
        return frozenset()
    expectations = _get_graduation_expectations(won_agents)
    won_agents = {pid: agent for pid, agent in won_agents.items() if pid in expectations}
    if not won_agents:
        return frozenset()
    outcomes = {
        proposal_id: _call_graduation_apply(proposal_id, expectations[proposal_id])
        for proposal_id in won_agents
    }
    still_pending = _read_won_pending_agents(
        "the apply outcomes go unreported, a row still pending is called again next writing cycle"
    )
    for proposal_id in still_pending or ():
        if proposal_id in outcomes:
            _warn_stage(
                STAGE_AREA.GRADUATION,
                f"trial {get_live_trial_key(proposal_id)}: proposal {proposal_id} still pending "
                f"after its apply call ({outcomes[proposal_id]})",
                "the next writing cycle calls again",
            )
    return frozenset(won_agents.values())


def _get_graduating_agents(won_agents: dict[int, str] | None) -> dict[int, str] | None:
    """The won pending rows less each one whose trial's A/A start is invalidated, WARNed by name;
    None, with a named WARN, when that read faults."""
    if not won_agents:
        return won_agents
    invalidated = _get_invalidated_trial_keys(STAGE_AREA.GRADUATION, "no apply call this cycle")
    if invalidated is None:
        return None
    for proposal_id in won_agents:
        if (key := get_live_trial_key(proposal_id)) in invalidated:
            _warn_stage(
                STAGE_AREA.GRADUATION,
                f"trial {key}: proposal {proposal_id} won on an A/A start invalidated since",
                "no apply call; the trial decision step ends its row unadjudicated",
            )
    return {
        proposal_id: agent
        for proposal_id, agent in won_agents.items()
        if get_live_trial_key(proposal_id) not in invalidated
    }


def _read_won_pending_agents(fault_scope: str) -> dict[int, str] | None:
    """Proposal id → agent of the won trials whose row is still pending: held and not open.

    None, with a named WARN, on a read fault. No PG layer → nothing readable. The open read
    follows the held one, so a trial decided between them is not taken for a won one only while
    the cycle is the sole decider.
    """
    if not HAS_PG_LOOP_WRITE:
        return {}
    try:
        held_trials = _pg_read_held_trials()
        open_trials = _pg_read_open_trials() if held_trials else {}
    except Exception as exc:  # noqa: BLE001 — a read fault holds the apply, never the cycle
        _warn_stage(
            STAGE_AREA.GRADUATION, f"won trials unreadable: {_describe_fault(exc)}", fault_scope
        )
        return None
    return dict(
        sorted(
            (proposal_id, agent)
            for agent, proposal_ids in held_trials.items()
            for proposal_id in proposal_ids
            if proposal_id not in open_trials.get(agent, [])
        )
    )


# each won proposal's pre-registration, decision and proposal rows; binds the pre-registration
# event and the proposal id list
_GRADUATION_EVIDENCE_SQL = (
    "SELECT (p.payload->>'proposal_id')::bigint, p.trial_key, p.agent, p.payload, d.payload, "
    "w.target_file, w.proposed_diff "
    "FROM core.autoagent_trial_ledger p "
    "JOIN core.autoagent_trial_ledger d ON d.dedupe_key = p.trial_key || ':decision' "
    "JOIN core.autoagent_proposals w ON w.id = (p.payload->>'proposal_id')::bigint "
    "WHERE p.event = %s AND (p.payload->>'proposal_id')::bigint = ANY(%s) ORDER BY p.id"
)


def _read_graduation_evidence(proposal_ids: Sequence[int]) -> list[GraduationEvidence]:
    """The won proposals' rows as stored; raises on a PG fault."""
    with _pg_connect() as conn, conn.cursor() as cur:
        cur.execute(
            _GRADUATION_EVIDENCE_SQL,
            (TRIAL_LEDGER.EVENT.LIVE_PREREGISTRATION, list(proposal_ids)),
        )
        rows = cur.fetchall()
    return [GraduationEvidence(*row) for row in rows]


def _get_graduation_expectations(won_agents: Mapping[int, str]) -> dict[int, GraduationExpectation]:
    """Each won proposal whose rows verify → what its apply must find; every other one WARNed by
    name and left out: a pre-registration or a win the daemon did not seal, a proposal row whose
    diff or target is not the sealed one, more than one pre-registration naming it, or a
    pre-registration under another trial key. A read fault → WARN, none."""
    try:
        evidence = _read_graduation_evidence(sorted(won_agents))
    except Exception as exc:  # noqa: BLE001 — a read fault holds the apply, never the cycle
        _warn_stage(
            STAGE_AREA.GRADUATION,
            f"won trials' provenance unreadable: {_describe_fault(exc)}",
            "no apply call this cycle",
        )
        return {}
    by_proposal: dict[int, list[GraduationEvidence]] = {}
    for item in evidence:
        by_proposal.setdefault(item.proposal_id, []).append(item)
    expectations: dict[int, GraduationExpectation] = {}
    for proposal_id in sorted(won_agents):
        rows = by_proposal.get(proposal_id, [])
        key = get_live_trial_key(proposal_id)
        if len(rows) != 1:
            verdict: GraduationExpectation | str = (
                f"{len(rows)} pre-registrations with a decision name it, not one"
            )
        elif rows[0].trial_key != key or rows[0].agent != won_agents[proposal_id]:
            verdict = "its pre-registration names another trial key or agent"
        else:
            verdict = get_graduation_verdict(rows[0])
        if isinstance(verdict, str):
            _warn_stage(
                STAGE_AREA.GRADUATION,
                f"trial {key}: proposal {proposal_id} refused — {verdict}",
                "no apply call; the row stays as it is",
            )
            continue
        expectations[proposal_id] = verdict
    return expectations


def _call_graduation_apply(proposal_id: int, expectation: GraduationExpectation) -> str:
    """The single-proposal apply with the daemon actor, never the regenerating path → its
    outcome as the WARN names it. The apply refuses unless the row it reads still holds the
    verified diff and the trial its verified text hash. No timeout: a killed apply could stop
    between its file write and its status write."""
    script = _INSTALL_ROOT / "autoagent" / "daemon-apply.sh"
    try:
        # stdout dropped, stderr inherited: the script's own refusal line reaches the cycle log
        # argv inline → the A/A scope closure walk resolves this run edge
        completed = subprocess.run(  # nosec — list form, no shell=True
            # the daemon's flip token — autoagent/daemon-apply.sh → REVIEW_ACTOR_FLIP
            ["bash", str(script), "--proposal-id", str(proposal_id), "--actor", "daemon-apply-flip", "--expect-diff-sha256", expectation.diff_sha256, "--expect-text-sha256", expectation.text_sha256],
            stdout=subprocess.DEVNULL,
            check=False,
        )
    except OSError as exc:
        return f"not started: {_describe_fault(exc)}"
    return f"exit {completed.returncode}"


def _drop_gated_patterns(
    agent: str,
    agent_patterns: list[Pattern],
    regression_gate: RegressionGateReport,
) -> list[Pattern]:
    """Anti-fossil lifecycle gates for one agent's patterns — BEFORE any Haiku spend.

    The four terminalizing gates (reverted, reject-streak, repeat-apply-cap,
    non-auto-fixable) run before the transient pair re-check; reverted runs FIRST
    (a human back-out outranks every generation-side verdict). repeat-apply-cap
    follows reject-streak because an 'applied' row RESETS that streak: the
    alternating apply/reject fossil is invisible to the streak gate and is exactly
    what the cap exists to catch.
    """
    # one shared fetch serves every proposal-history gate (none mutates rows)
    # None (PG off / read error) → every gate skipped, each gate's own fail-open, no doomed re-fetch
    history_rows = _fetch_proposal_history(agent)
    if history_rows is not None:
        agent_patterns = drop_reverted_patterns(agent, agent_patterns, rows=history_rows)
        agent_patterns = drop_reject_streak_patterns(agent, agent_patterns, rows=history_rows)
        agent_patterns = drop_apply_capped_patterns(agent, agent_patterns, rows=history_rows)
    agent_patterns = drop_non_auto_fixable_patterns(agent, agent_patterns)
    agent_patterns = drop_pair_failing_patterns(agent, agent_patterns)
    # Non-terminalizing and reversible: the block lapses with the warning.
    return drop_regression_blocked_patterns(
        agent,
        agent_patterns,
        regression_gate,
        live=regression_gate_live_enabled(),
    )


def build_patch_result(
    agent: str,
    agent_patterns: list[Pattern],
    *,
    cycle_date: str,
    agents_dir: Path,
    seen_targets: set[str],
    skip_haiku: bool,
    skip_pre_verify: bool,
    skip_loop_emit: bool,
    preregistration: PreregistrationSource | None = None,
) -> PatchResult:
    """Generation unit — one agent's gated patterns → one routed proposal row.

    Runs the timeout back-off, the Haiku generation, classification, pre-verify
    routing, the live pre-registration payload, the floor and the same-agent supersede.
    ``seen_targets`` is the cycle's conflict set: read, then extended in place.
    ``cycle_date`` is the identity the supersede spares; ``preregistration`` sizes the payload —
    None, no payload.
    """
    # Chronic Haiku-timeout back-off (generation side) — BEFORE the Haiku call.
    # A target that already timed out TIMEOUT_BACKOFF_THRESHOLD consecutive
    # times re-selects from core.learning_log every cycle with no memory of
    # those failures; without this gate it burns a fresh HAIKU_TIMEOUT_SEC call
    # and re-emits the 'partial'-causing error indefinitely. Skip the Haiku call
    # entirely and emit a loud, persisted back-off record instead. skip_haiku
    # (test/preflight) bypasses the gate — no real generation happens there.
    target_md = agents_dir / f"{agent}.md"
    timeout_streak = 0 if skip_haiku else consecutive_timeout_count(str(target_md))
    is_backoff_skip = timeout_streak >= TIMEOUT_BACKOFF_THRESHOLD
    if is_backoff_skip:
        # Self-lock guard: the streak's own break condition is produced only
        # by the call this branch suppresses, so a bounded hold opens for one
        # cycle and lets that call happen. Read only here — the rare path.
        backoff_state = read_backoff_state(str(target_md))
        if backoff_state.probe_due:
            is_backoff_skip = False
            sys.stderr.write(
                f"[daemon-cycle] timeout-backoff: agent={agent} held "
                f"{backoff_state.held_cycles} consecutive cycles "
                f"(bound {TIMEOUT_BACKOFF_PROBE_CYCLES}) — admitting ONE probe "
                f"generation (streak {timeout_streak}, "
                f"{backoff_state.superseded_skipped} row(s) looked past as "
                f"recorded under a superseded ceiling).\n"
            )
    if is_backoff_skip:
        sys.stderr.write(
            f"[daemon-cycle] timeout-backoff: agent={agent} target={target_md.name} "
            f"reached {timeout_streak} consecutive haiku timeouts "
            f"(threshold {TIMEOUT_BACKOFF_THRESHOLD}) — SKIP generation "
            f"(no Haiku call, snoozed). Recovers on the next non-timeout cycle.\n"
        )
        proposal = backoff_skip_proposal(str(target_md), timeout_streak)
    else:
        proposal = generate_consolidated_proposal(
            agent,
            agent_patterns,
            agents_dir=agents_dir,
            skip_haiku=skip_haiku,
        )
        # Intra-cycle spacing (FIX #5): a small sleep after each REAL Haiku
        # call so the per-agent loop does not self-contend its shared
        # OAuth/usage window (effective concurrency cap of 1 with a gap).
        # Bounded + cheap; skipped on test/preflight (skip_haiku) and the
        # back-off branch (no real call there). 0 disables.
        if not skip_haiku and INTER_CALL_SPACING_SEC > 0:
            time.sleep(INTER_CALL_SPACING_SEC)
    # Lead pattern = group head (freq DESC) — feeds the date / single-pattern
    # context for pre-verify / promotion (the label is computed separately).
    lead_pattern = agent_patterns[0]
    consolidated_label = _consolidated_pattern_label(agent, agent_patterns)

    target_path = Path(proposal.target_file)
    classification = classify_patch_area(
        proposal,
        target_path,
        seen_targets=seen_targets,
        agents_dir=agents_dir,
    )
    # Track only successfully-resolved targets for conflict detection.
    if classification != "reject" or proposal.proposed_diff.strip():
        seen_targets.add(str(target_path.resolve()))

    haiku_status = _get_haiku_status(
        proposal, skip_haiku=skip_haiku, is_backoff_skip=is_backoff_skip
    )

    # Pre-verify gate. Only body-auto candidates pay the LLM cost;
    # frontmatter-dryrun is already user-bound, reject is a no-op.
    #
    # 2-tier (auto/safety) branch logic:
    #   - safety match           → approval_tier='safety', status='pending'
    #   - verified non-safety    → approval_tier='auto',   status='pending'
    #   - unverified non-safety  → classification flipped to 'reject',
    #                              approval_tier='', status='' (auto-reject;
    #                              quality issue absorbed by the impl-retry
    #                              upstream — user queue is NOT a fallback)
    #
    # A pre-verify fail without a safety match signals a quality issue, not an
    # authorization gap.
    if classification == "body-auto":
        verify = run_pre_verify(
            proposal,
            lead_pattern,
            skip_pre_verify=skip_pre_verify or skip_haiku,
        )
        safety_flag = classify_safety_tier(proposal)
        if safety_flag == "safety":
            # Safety override — always queue for explicit user approval,
            # regardless of pre-verify verdict (security-first per
            # core-security.md High-impact actions).
            approval_tier = "safety"
            status_value = "pending"
            # Loud WARN when a diff-embedded hazard recipe reached the safety
            # gate (Precondition Loud-Fail — never silent). Only a diff trigger
            # warns: a path/frontmatter safety hit is self-evident from the
            # target, whereas the diff pattern that caught the hazard is not.
            diff_hit = match_sensitive_diff(proposal.proposed_diff)
            if diff_hit is not None:
                sys.stderr.write(
                    f"[daemon-cycle] WARN: safety-diff match — agent={agent} "
                    f"target={proposal.target_file} pattern=/{diff_hit}/ → "
                    "routed to Tier-2 user-approval queue (NOT auto-applied).\n"
                )
        elif verify.passed:
            approval_tier = "auto"
            status_value = "pending"  # apply stage flips this to 'applied'
        else:
            # Pre-verify did NOT pass. Distinguish a GENUINE quality verdict
            # (the verifier ran and refused the candidate → auto-reject) from
            # an INFRA non-adjudication (verifier timeout / CLI-missing /
            # non-zero exit → the candidate was never adjudicated). Recording
            # an infra OUTAGE as a terminal 'rejected' carries the GENERATOR
            # rationale, which the kill-streak classifier reads as a quality
            # reject → the consecutive_reject streak fossilizes healthy agents
            # on an infra night (DF-6). Route infra failures to 'pending'
            # (re-verified next cycle) so the streak is untouched.
            #
            # For a genuine quality reject: persist 'rejected' explicitly — an
            # empty sentinel was coerced to 'pending' downstream, fossilizing
            # auto-reject rows at pending. The Haiku retry already absorbed the
            # recoverable subset upstream, so this residual should NOT block
            # user attention (the user queue is NOT a quality fallback).
            classification, approval_tier, status_value = route_failed_pre_verify(
                classification, verify.status
            )
            if status_value == "pending":
                sys.stderr.write(
                    "[daemon-cycle] WARN: pre-verify INFRA failure "
                    f"(status={verify.status}) for agent={agent} "
                    f"target={proposal.target_file} — row left pending, NOT a "
                    "quality reject (consecutive_reject streak untouched)\n"
                )
    elif classification == "frontmatter-dryrun":
        # Frontmatter identity (name / tools / scope / etc.) is a safety trigger
        # (LLM06 Excessive Agency). Surface as safety tier; pre-verify is
        # skipped since the dryrun bucket already gates on human review.
        verify = None
        approval_tier = "safety"
        status_value = "pending"
    else:
        # 'reject' or a back-off marker → explicit terminal status, never re-picked by
        # apply or stale-drain (an empty sentinel was coerced to 'pending' → fossilized);
        # a marker ran no Haiku call, so its rationale classifies non-adjudicating
        verify = None
        approval_tier = ""
        status_value = get_reject_status(proposal.rationale)

    promotion_tier = "mention"

    # bound: a verified non-safety candidate of a passing lead pattern, writing cycle → trial opens
    # off-map agents: no code-side stop, pre-verify's C3 directive the only one
    preregistration_payload = _get_bound_preregistration_payload(
        preregistration,
        TrialCandidate(
            lead_pattern,
            (approval_tier, status_value),
            proposal.proposed_diff,
            Path(proposal.target_file),
        ),
        skip_loop_emit=skip_loop_emit,
    )
    # floor: every unbound auto candidate terminal this cycle — pending it has no apply path
    # safety tier untouched (auto-only floor) → the human queue kept
    terminalize = resolve_floor_terminalization(
        classification=classification,
        approval_tier=approval_tier,
        status_value=status_value,
        promotion_tier=promotion_tier,
        rationale=proposal.rationale,
        is_bound=preregistration_payload is not None,
    )
    classification = terminalize.classification
    approval_tier = terminalize.approval_tier
    status_value = terminalize.status_value
    effective_rationale = terminalize.rationale
    if terminalize.terminalized:
        sys.stderr.write(
            "[daemon-cycle] INFO: closed-apply terminalize — auto candidate for "
            f"agent={agent} target={proposal.target_file} "
            f"(promotion_tier='{promotion_tier}', label only); "
            "persisted status='unadjudicated' instead of auto-pending limbo\n"
        )
    elif preregistration_payload is not None:
        sys.stderr.write(
            f"[daemon-cycle] INFO: live trial opening — auto candidate for agent={agent} "
            f"target={proposal.target_file} bound to a live pre-registration; "
            "stored pending auto, in trial\n"
        )

    # T4 prose-only-add detection — DETECTION-ONLY WARNING per candidate patch
    # diff (added>0, removed==0, no hook file touched). It NEVER rejects the
    # patch; it only produces a warning verdict, PERSISTED on the proposal row.
    prose_only_add: bool | None = None
    if proposal.proposed_diff:
        try:
            prose_only_add = bool(
                classify_prose_only_add(
                    proposal.proposed_diff,
                    target_file=str(proposal.target_file),
                )["warning"]
            )
        except Exception as exc:  # noqa: BLE001 — branched below, never absorbed
            # Same named-channel treatment as the corpus-audit emit: the lost
            # measurement is enumerable afterwards, and the cycle continues.
            record_sink_degradation("patch_classification", exc)
    if not skip_loop_emit and proposal.proposed_diff:
        # Deterministic reference-resolution guard — WARNS on an added line
        # that cites an unresolved ~/.claude/*.md or rules/*.md pointer (the
        # C1-C4 LLM verifier does no on-disk existence check). Detection-only.
        try:
            classify_dead_reference(
                proposal.proposed_diff, target_file=str(proposal.target_file)
            )
        except Exception as exc:  # noqa: BLE001 — detection must never break the cycle
            sys.stderr.write(
                "[daemon-cycle] WARN: classify_dead_reference raised — reference "
                f"resolution lost: {type(exc).__name__}: {str(exc)[:160]}\n"
            )

    # same-agent supersede on a pending emit → the agent's OTHER pending rows closed (no backlog)
    # skip_loop_emit (test/preflight) touches no PG → no supersede
    # scope = the candidate's tier: auto closes auto rows, safety / infra-pending every tier
    # never closed: a row a held live trial names
    # spared: the cycle date + consolidated label this run's own push updates
    if status_value == "pending" and not skip_loop_emit:
        supersede_prior_pending_for_agent(
            agent,
            proposal.target_file,
            cycle_date=cycle_date,
            pattern_label=consolidated_label,
            candidate_tier=approval_tier,
        )

    return PatchResult(
        pattern_label=consolidated_label,
        pattern_agent=agent,
        pattern_frequency=lead_pattern.frequency,
        target_file=proposal.target_file,
        classification=classification,
        rationale=effective_rationale,
        proposed_diff=proposal.proposed_diff,
        haiku_status=haiku_status,
        # Accurate count from the FULL diff (proposed_diff is stored
        # whole or, past STORED_DIFF_CHAR_LIMIT, refused and stored empty
        # → cannot be re-derived without zeroing every refused row).
        estimated_added_lines=proposal.estimated_added_lines,
        estimated_removed_lines=proposal.estimated_removed_lines,
        # error drives the cycle 'partial' status (_pg_push_autoagent_cycle.py
        # saw_error). A chronic-timeout back-off is an INTENTIONAL bounded
        # skip, NOT a cycle error — leave error empty so a backed-off
        # candidate stops flipping every cycle to 'partial' (the rationale is
        # still persisted on the proposal row + emitted to stderr for
        # observability). The non-backoff timeout (streak < threshold) keeps
        # surfacing as an error so the first N timeouts remain visible.
        error=(
            ""
            if proposal.proposed_diff or skip_haiku or is_backoff_skip
            else proposal.rationale
        ),
        pre_verify_passed=verify.passed if verify is not None else None,
        pre_verify_status=verify.status if verify is not None else "",
        pre_verify_rationale=verify.rationale if verify is not None else "",
        pre_verify_axes=_compose_pre_verify_axes(
            verify.axes if verify is not None else None, prose_only_add
        ),
        pre_verify_latency_ms=verify.latency_ms if verify is not None else 0,
        approval_tier=approval_tier,
        status=status_value,
        promotion_tier=terminalize.promotion_tier,
        # Carry the structured Haiku-failure evidence from the proposal
        # into the SERIALIZED row. Without this copy the dataclass
        # defaults ('' / None) reach PG → failure_class stays empty and
        # the cost-guard badge never lights (the live failure_class=['','']
        # symptom). raw_response head is redacted (a 401 stream may echo a
        # token) and bounded to 400 chars.
        failure_class=proposal.failure_class,
        failure_returncode=proposal.failure_returncode,
        failure_signal=proposal.failure_signal,
        failure_duration_ms=proposal.failure_duration_ms,
        failure_attempt=proposal.failure_attempt,
        failure_probe_result=proposal.failure_probe_result,
        failure_log_path=proposal.failure_log_path,
        failure_raw_head=redact_secrets(proposal.raw_response[:400]),
        # Same explicit-copy duty as the failure_* block above — an omitted
        # mirror silently reaches PG as the dataclass default.
        generation_duration_ms=proposal.generation_duration_ms,
        # Lead pattern only: the column holds one link per proposal row.
        learning_pattern_id=lead_pattern.row_id or None,
        generator_input_version=GENERATOR_INPUT_VERSION,
        preregistration_payload=preregistration_payload,
    )


class TrialCandidate(NamedTuple):
    """A routed candidate's inputs to its live pre-registration."""

    lead_pattern: Pattern
    route: tuple[str, str]  # (approval tier, status)
    diff: str
    target: Path  # the agent body the apply lands the diff on


def _get_bound_preregistration_payload(
    source: PreregistrationSource | None, candidate: TrialCandidate, *, skip_loop_emit: bool
) -> dict | None:
    """The live pre-registration payload of a bound candidate; None leaves it to the floor.

    Bound: routed (approval tier, status) = ('auto', 'pending') in a writing cycle, its lead
    pattern among the cycle's power passes — sized on that pass at the cycle's detection start,
    its window row from the cycle's roster read; a failed read binds nothing.
    """
    lead_pattern, route, diff, target = candidate
    if skip_loop_emit or route != ("auto", "pending") or source is None:
        return None
    windows = source.power.windows
    power_pass = _get_lead_pass(source.power, lead_pattern)
    if windows is None or power_pass is None:
        return None
    canary_text = _get_trialable_canary_text(diff, power_pass.pattern, target)
    spawns = None if canary_text is None else source.roster.get_spawns()
    if spawns is None:
        return None
    row = get_redelegation_row(spawns, power_pass, windows)
    inputs = PreregistrationInputs(windows.start.detection, canary_text, row)
    payload = get_preregistration_payload(power_pass, inputs)
    try:
        return seal_preregistration_payload(
            payload, agent=lead_pattern.agent, target_name=target.name, diff=diff
        )
    except (OSError, TypeError) as exc:
        sys.stderr.write(
            f"[daemon-cycle] WARN: live trial refused — agent={lead_pattern.agent} "
            f"pattern={lead_pattern.row_id}: pre-registration not sealed "
            f"({_describe_fault(exc)}); no pre-registration, the floor closes the candidate\n"
        )
        return None


# -- provenance of the trial ledger rows the cycle acts on ----------------------------------------
#
# A live trial's pre-registration and decision rows sit in a table any local process can write.
# Each row the cycle writes is sealed with the daemon key (autoagent/lib/daemon_signing.py); the
# trial stage writes no canary for a pre-registration it cannot verify, and graduation applies no
# proposal unless its pre-registration and its win both verify and the proposal row still holds
# the very diff the pre-registration sealed.

PROVENANCE_KEY = "provenance"


def get_preregistration_seal_fields(payload: Mapping, agent: str) -> dict[str, object] | None:
    """The sealed fields of a pre-registration payload read back with its row's agent; None when
    the payload lacks a field the seal binds."""
    if not isinstance(payload, Mapping):
        return None
    provenance = payload.get(PROVENANCE_KEY)
    canary = payload.get("canary")
    if not isinstance(provenance, Mapping) or not isinstance(canary, Mapping):
        return None
    fields = {
        "agent": agent,
        "target": provenance.get("target"),
        "diff_sha256": provenance.get("diff_sha256"),
        "text_sha256": canary.get("text_sha256"),
        "metric_key": payload.get("metric_key"),
        "detection_start": payload.get("detection_start"),
        "aa_start_id": payload.get("aa_start_id"),
    }
    for name in ("target", "diff_sha256", "text_sha256", "metric_key", "detection_start"):
        if not isinstance(fields[name], str):
            return None
    aa_start_id = fields["aa_start_id"]
    if aa_start_id is not None and (isinstance(aa_start_id, bool) or not isinstance(aa_start_id, int)):
        return None
    return fields


def seal_preregistration_payload(payload: dict, *, agent: str, target_name: str, diff: str) -> dict:
    """The payload with its provenance: the target's name, the diff's sha256 and the mac over
    them, the agent, the canary text hash and the trial's frozen identity. Raises OSError when
    no key can be held."""
    if _DAEMON_SIGNING_IMPORT_EXC is not None:
        raise daemon_signing_unavailable()
    provenance = {"target": target_name, "diff_sha256": _get_text_sha256(diff)}
    sealed = {**payload, PROVENANCE_KEY: provenance}
    fields = get_preregistration_seal_fields(sealed, agent)
    if fields is None:
        raise TypeError("the pre-registration lacks a field its seal binds")
    provenance["mac"] = daemon_signing.sign(daemon_signing.PURPOSE.PREREGISTRATION, fields)
    return sealed


def get_preregistration_refusal(payload: object, agent: str) -> str | None:
    """Why a stored pre-registration is not the daemon's own; None when its seal verifies."""
    if _DAEMON_SIGNING_IMPORT_EXC is not None:
        return f"the signing module is unavailable ({_describe_fault(_DAEMON_SIGNING_IMPORT_EXC)})"
    fields = get_preregistration_seal_fields(payload, agent) if isinstance(payload, Mapping) else None
    if fields is None:
        return "its pre-registration carries no provenance the daemon sealed"
    mac = payload[PROVENANCE_KEY].get("mac")
    if not daemon_signing.verify(daemon_signing.PURPOSE.PREREGISTRATION, fields, mac):
        return "its pre-registration's provenance does not verify under the daemon key"
    return None


def get_win_seal_fields(trial_key: str, agent: str, preregistration_mac: str) -> dict[str, object]:
    return {"trial_key": trial_key, "agent": agent, "outcome": "win", "preregistration": preregistration_mac}


def _seal_live_decision(trial_key: str, agent: str, payload: dict, preregistration: object) -> dict:
    """A win's payload with its mac inside the win object (a key beside it would change the
    decision's outcome, read as its one top-level key); every other decision unchanged. A win
    whose pre-registration is unsealed, or no key → unsealed: graduation refuses it by name."""
    win = payload.get("win") if isinstance(payload, dict) else None
    if not isinstance(win, dict) or _DAEMON_SIGNING_IMPORT_EXC is not None:
        return payload
    provenance = preregistration.get(PROVENANCE_KEY) if isinstance(preregistration, Mapping) else None
    preregistration_mac = provenance.get("mac") if isinstance(provenance, Mapping) else None
    if not isinstance(preregistration_mac, str):
        return payload
    try:
        mac = daemon_signing.sign(
            daemon_signing.PURPOSE.LIVE_DECISION,
            get_win_seal_fields(trial_key, agent, preregistration_mac),
        )
    except OSError:
        return payload
    return {**payload, "win": {**win, PROVENANCE_KEY: {"mac": mac}}}


class GraduationEvidence(NamedTuple):
    """One won proposal's rows as graduation reads them."""

    proposal_id: int
    trial_key: str
    agent: str  # the pre-registration row's
    preregistration: object  # its payload
    decision: object  # the decision row's payload
    target_file: str | None  # the proposal row's
    proposed_diff: str | None  # the proposal row's


class GraduationExpectation(NamedTuple):
    """What the apply must find: the diff the pre-registration sealed and its canary text hash."""

    diff_sha256: str
    text_sha256: str


def get_graduation_verdict(evidence: GraduationEvidence) -> GraduationExpectation | str:
    """The apply's expectation when every row verifies; otherwise why graduation refuses."""
    refusal = get_preregistration_refusal(evidence.preregistration, evidence.agent)
    if refusal is not None:
        return refusal
    payload = evidence.preregistration
    provenance = payload[PROVENANCE_KEY]
    win = evidence.decision.get("win") if isinstance(evidence.decision, Mapping) else None
    win_provenance = win.get(PROVENANCE_KEY) if isinstance(win, Mapping) else None
    win_mac = win_provenance.get("mac") if isinstance(win_provenance, Mapping) else None
    fields = get_win_seal_fields(evidence.trial_key, evidence.agent, provenance["mac"])
    if not daemon_signing.verify(daemon_signing.PURPOSE.LIVE_DECISION, fields, win_mac):
        return "its win carries no provenance the daemon sealed"
    if not isinstance(evidence.proposed_diff, str) or not isinstance(evidence.target_file, str):
        return "its proposal row holds no diff or target"
    if _get_text_sha256(evidence.proposed_diff) != provenance["diff_sha256"]:
        return "its proposal row's diff is not the diff its pre-registration sealed"
    if Path(evidence.target_file).name != provenance["target"]:
        return "its proposal row's target is not the target its pre-registration sealed"
    return GraduationExpectation(provenance["diff_sha256"], payload["canary"]["text_sha256"])


# -- the owner's approval of a live trial's canary text -------------------------------------------


def get_trial_trust_refusal(trial: "TrialCanary") -> str | None:
    """Why the trial stage may not write this trial's canary; None when its pre-registration is
    the daemon's own and the owner approved its exact canary text."""
    refusal = get_preregistration_refusal(trial.payload, trial.agent)
    if refusal is not None:
        return refusal
    text_sha256 = trial.payload["canary"]["text_sha256"]
    if not daemon_signing.has_trial_approval(trial.key, trial.agent, text_sha256):
        return (
            "its canary text awaits the owner's approval — review it with "
            f"`python3 {Path(__file__).resolve()} --approve-trial {trial.key}`"
        )
    return None


def get_terminal_safe_text(text: str) -> str:
    """The text as the owner must read it: every character a terminal would act on or hide
    (escape sequences, carriage returns, bidi and zero-width controls) escaped; newlines and tabs
    kept."""
    return "".join(
        char
        if char in "\n\t" or char.isprintable()
        else (f"\\x{ord(char):02x}" if ord(char) < 0x100 else f"\\u{ord(char):04x}")
        for char in text
    )


# Agent sessions set these in every tool's environment; an approval is the owner's act, not theirs
_AGENT_SESSION_ENV = ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT")
APPROVAL_PROMPT_HEX = 12


def approve_trial(
    trial_key: str,
    *,
    stdin=None,
    stdout=None,
    environ: Mapping[str, str] | None = None,
) -> int:
    """--approve-trial: show one open live trial's exact canary text and record the owner's
    approval of it → 0; refused (nothing written) → ExitCode.TRIAL_APPROVAL_REFUSED.

    Refused: from an agent session's environment, without an interactive terminal on both ends,
    for a trial that is not open, whose pre-registration the daemon did not seal, whose text does
    not hash to its pre-registered hash, or when the typed confirmation is not the first
    APPROVAL_PROMPT_HEX characters of that hash.
    """
    stdin = sys.stdin if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    environ = os.environ if environ is None else environ

    def refuse(reason: str) -> int:
        sys.stderr.write(f"[daemon-cycle] --approve-trial refused: {reason}; nothing written\n")
        return ExitCode.TRIAL_APPROVAL_REFUSED

    if any(environ.get(name) for name in _AGENT_SESSION_ENV):
        return refuse("run from an agent session — the approval is the owner's, typed in a terminal")
    if not (stdin.isatty() and stdout.isatty()):
        return refuse("no interactive terminal")
    if _DAEMON_SIGNING_IMPORT_EXC is not None:
        return refuse(f"signing module unavailable ({_describe_fault(_DAEMON_SIGNING_IMPORT_EXC)})")
    try:
        trials = [trial for trial in _read_trial_canaries() if trial.key == trial_key]
    except Exception as exc:  # noqa: BLE001 — a read fault refuses, never approves
        return refuse(f"open live trials unreadable ({_describe_fault(exc)})")
    if len(trials) != 1:
        return refuse(f"no open live trial {trial_key}")
    [trial] = trials
    refusal = get_preregistration_refusal(trial.payload, trial.agent)
    if refusal is not None:
        return refuse(f"trial {trial_key}: {refusal}")
    canary = trial.payload["canary"]
    text, text_sha256 = canary.get("text"), canary["text_sha256"]
    if not isinstance(text, str) or _get_foreign_text_sha256(text) != text_sha256:
        return refuse(f"trial {trial_key}: its canary text does not hash to its pre-registered hash")
    shown = get_terminal_safe_text(text)
    stdout.write(
        f"Live trial {trial_key}\nagent: {get_terminal_safe_text(trial.agent)}\ntext sha256: {text_sha256}\n"
        + (
            "Characters a terminal would not show as written are escaped below (\\x.., \\u....).\n"
            if shown != text
            else ""
        )
        + "Every treatment-arm spawn of this agent receives exactly the text between the markers:\n"
        "----- BEGIN CANARY TEXT -----\n"
        f"{shown}"
        f"{'' if shown.endswith(chr(10)) else chr(10)}"
        "----- END CANARY TEXT -----\n"
        f"Type the first {APPROVAL_PROMPT_HEX} characters of the text sha256 to approve it: "
    )
    stdout.flush()
    answer = stdin.readline().strip().lower()
    if answer != text_sha256[:APPROVAL_PROMPT_HEX]:
        return refuse("the confirmation did not match")
    try:
        path = daemon_signing.write_trial_approval(
            trial_key, trial.agent, text_sha256, _get_utc_now().isoformat()
        )
    except (OSError, ValueError) as exc:
        return refuse(f"approval not stored ({_describe_fault(exc)})")
    stdout.write(f"approved — recorded at {path}; the next writing cycle writes its canary\n")
    return 0


def _get_lead_pass(power: PowerResult, lead_pattern: Pattern) -> PowerPass | None:
    """The cycle's power pass of the candidate's own lead pattern; None when it has none."""
    lead_key = (lead_pattern.agent, lead_pattern.row_id, lead_pattern.metric_key)
    for power_pass in power.passes:
        pattern = power_pass.pattern
        if (pattern.agent, pattern.row_id, pattern.metric_key) == lead_key:
            return power_pass
    return None


def _get_trialable_canary_text(diff: str, pattern: Pattern, target: Path) -> str | None:
    """The diff's rendered canary block; None, with a named WARN, when the diff is untrialable."""
    canary_text = get_canary_text(diff)
    refusal = _get_canary_refusal(diff, canary_text, target)
    if refusal is None:
        return canary_text
    sys.stderr.write(
        f"[daemon-cycle] WARN: live trial refused — agent={pattern.agent} "
        f"pattern={pattern.row_id}: {refusal}; no pre-registration, the floor closes "
        "the candidate\n"
    )
    return None


def _get_canary_refusal(diff: str, canary_text: str, target: Path) -> str | None:
    """Why the diff cannot be trialled; None when it can.

    - more than one file header: the canary renders one body's block — named ahead of the
      removed-line reading, which takes a later header for body
    - a removed line: injection can only add, so the canary never carries what graduation removes
    - no added line: the empty block is the A/A's own text, so its delivery reads as the A/A's
    - over the hook's cap: refused, never truncated — truncated text was never pre-registered,
      so a win would describe text that never graduates
    - outside the landing zone: the apply's own guard refuses it on the current target, so a
      win would never land — checked last, through the apply's own guard module
    """
    if len(_get_diff_header_pairs(diff)) > 1:
        return "the diff carries more than one file header"
    if _count_removed_lines(diff):
        return "the diff removes a line"
    if not _count_added_lines(diff):
        return "the diff adds no line"
    size = len(canary_text.encode("utf-8"))
    if size > CANARY.MAX_BYTES:
        return f"rendered canary block {size} B exceeds the {CANARY.MAX_BYTES} B cap"
    try:
        verdict = _get_landing_zone_verdict(diff, target)
    except (ImportError, ValueError) as exc:
        return f"the apply's landing-zone verdict is unavailable ({_describe_fault(exc)})"
    if verdict != "ok":
        return f"the apply's landing-zone guard reads {verdict} on {target.name}"
    return None


def _get_landing_zone_verdict(diff: str, target: Path) -> str:
    """The apply's landing-zone verdict on the current target, from the guard module it runs.

    Raises ImportError (the guard module did not import) or ValueError (a target that is
    not UTF-8 text, on which the apply's guard process fails too).
    """
    if _LANDING_ZONE_GUARD_IMPORT_EXC is not None:
        raise ImportError(_describe_fault(_LANDING_ZONE_GUARD_IMPORT_EXC))
    return landing_zone_guard.get_verdict(diff, str(target))


def _get_haiku_status(
    proposal: PatchProposal, *, skip_haiku: bool, is_backoff_skip: bool
) -> str:
    """The proposal's haiku_status: its parse path, then the escalated-bound suffix."""
    # Map proposal.parse_mode to haiku_status so cycle JSON shows the
    # explicit recovery path. NO silent coerce — fuzzy/retried states
    # surface distinctly from strict happy path.
    #
    # parse_mode='quota-limit' → haiku_status='skipped:quota-limit'. Branch
    # ordering: quota check comes BEFORE empty-diff fallback because quota
    # always yields empty diff (would otherwise collapse to empty-or-error
    # and lose the budget-exhaustion signal in monitor dashboard).
    if skip_haiku:
        haiku_status = "skipped:test"
    elif is_backoff_skip:
        # Chronic-timeout back-off — distinct status so the monitor dashboard
        # can flag a backed-off candidate vs. a generic empty/error. Branch
        # FIRST among the non-test cases (it always yields an empty diff and
        # must not collapse into 'skipped:empty-or-error').
        haiku_status = TIMEOUT_BACKOFF_HAIKU_STATUS
    elif proposal.parse_mode == "budget-too-low":
        # Local budget-config failure — distinct from external quota. Like quota,
        # it always yields an empty diff, so branch before empty-or-error to
        # preserve the signal.
        haiku_status = "skipped:budget-too-low"
    elif proposal.parse_mode == "quota-limit":
        haiku_status = "skipped:quota-limit"
    elif proposal.parse_mode == "transient-overload":
        # Transient infra blip (Overloaded / 529 / connection reset / timeout)
        # whose bounded retries were exhausted. Always an empty diff, so branch
        # before empty-or-error to keep the infra-blip signal distinct from a
        # genuinely empty / parse-failed output in the monitor dashboard.
        haiku_status = "skipped:transient"
    elif proposal.parse_mode == "auth-failure":
        # 401/credential failure (expired non-interactive OAuth token). Always
        # an empty diff, so branch before empty-or-error to keep the auth
        # signal distinct from a genuinely empty / parse-failed output — the
        # monitor cost-guard chip reads this to show "Auth fault", not a
        # spending warning.
        haiku_status = "skipped:auth"
    elif proposal.parse_mode == "timeout-stall":
        # Escalated-retry timeout — a TRUE stall (even the longer bound
        # produced nothing), distinct from a slow generation that completed.
        # Always an empty diff → branch before empty-or-error so the stall
        # stays queryable.
        haiku_status = "skipped:timeout-stall"
    elif not proposal.proposed_diff:
        haiku_status = "skipped:empty-or-error"
    elif proposal.parse_mode == "escalated":
        # Legacy tag — no longer produced, kept so a persisted or out-of-tree
        # shape still resolves instead of collapsing into the plain 'ok' else.
        haiku_status = "ok:escalated"
    elif proposal.parse_mode == "retried":
        haiku_status = "ok:retried"
    elif proposal.parse_mode == "fuzzy":
        haiku_status = "ok:fuzzy-parsed"
    else:
        haiku_status = "ok"

    # Second axis: a clean parse at the escalated bound is slow generation,
    # not a stall. Suffix-composed so the parse path above survives it.
    return build_escalated_haiku_status(
        haiku_status, escalated_timeout=proposal.escalated_timeout
    )


# -- CLI entry --------------------------------------------------------------


def _main(argv: list[str]) -> int:
    """CLI shim — exists primarily for `python -m daemon_cycle` debugging.

    Production entry is daemon-cycle.sh which calls run_cycle() via this shim.
    """
    import argparse

    parser = argparse.ArgumentParser(prog="daemon_cycle")
    parser.add_argument("--limit", type=int, default=DEFAULT_PATTERN_LIMIT)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--skip-haiku", action="store_true")
    parser.add_argument(
        "--skip-pre-verify",
        action="store_true",
        help="Skip Phase 3 pre-verify (test/preflight). Implied by --skip-haiku/--dry-run.",
    )
    parser.add_argument(
        "--skip-loop-emit",
        action="store_true",
        help="Skip Phase 5 PG loop-event UPSERT (test/preflight). Implied by --dry-run.",
    )
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--log-path", type=Path, default=DEFAULT_LEARNING_LOG)
    parser.add_argument("--agents-dir", type=Path, default=DEFAULT_AGENTS_DIR)
    parser.add_argument(
        "--regenerate-stale",
        action="store_true",
        help="FU-3 standalone: re-derive stale pending-proposal diffs against "
        "current agent files, UPDATE proposed_diff in PG, then exit (no cycle). "
        "Honors --dry-run (detect + re-derive, skip the UPDATE).",
    )
    parser.add_argument(
        "--proposal-id",
        type=int,
        default=None,
        help="FU-3 single-proposal mode (requires --regenerate-stale): regen + "
        "pre-verify ONLY this proposal id. Emits a single-result JSON to stdout "
        "and routes the verdict (regenerated/already_applied/invalid/"
        "unrecoverable/in_trial) for the accept-path. Honors --dry-run.",
    )
    parser.add_argument(
        "--skip-pre-verify-single",
        action="store_true",
        help="FU-3 single-proposal: skip the pre-verify Haiku call (test only); "
        "any re-derivable diff reports action=invalid (skip ⇒ not passed).",
    )
    parser.add_argument(
        "--backfill-auth-mislabel",
        action="store_true",
        help="P2c standalone: relabel historically auth-mislabeled proposal rows "
        "(haiku_status='skipped:empty-or-error' + 'haiku non-zero exit' rationale) "
        "to 'skipped:auth' when a per-row 401 failure log exists, then exit (no "
        "cycle). Evidence-gated + idempotent. Honors --dry-run.",
    )
    parser.add_argument(
        "--removal-evidence",
        action="store_true",
        help="Removal gate query (requires --target): read a stored diff on "
        "stdin and print `verdict<TAB>live<TAB>count` plus the declared removal "
        "set. Read-only; the apply path calls it per patch.",
    )
    parser.add_argument(
        "--target",
        type=Path,
        default=None,
        help="Agent body the --removal-evidence query resolves its removal set "
        "against.",
    )
    parser.add_argument(
        "--parked-pattern-guard",
        action="store_true",
        help="Apply guard query: read selected proposal JSON lines on stdin and print "
        "one JSON verdict naming proposals whose covered pattern rows are all terminal. "
        "Read-only unless --reject-parked.",
    )
    parser.add_argument(
        "--reject-parked",
        action="store_true",
        help="With --parked-pattern-guard: transition guarded pending/snoozed proposals "
        "to rejected.",
    )
    parser.add_argument(
        "--backfill-unadjudicated",
        action="store_true",
        help="Relabel non-verdict rejected proposal rows to unadjudicated, then exit (no "
        "cycle). Requires --reports-dir and the caller's .apply-lock there.",
    )
    parser.add_argument(
        "--reports-dir",
        type=Path,
        default=None,
        help="With --backfill-unadjudicated: dir holding .apply-lock, the re-arm marker "
        "and the completion record.",
    )
    parser.add_argument(
        "--aa-start",
        action="store_true",
        help="Open an A/A on the installed manifest fingerprint (one aa-start ledger row), "
        "then exit (no cycle). Refused with exit 14 and a named reason; takes no --dry-run.",
    )
    parser.add_argument(
        "--aa-invalidate",
        type=int,
        default=None,
        metavar="START_ID",
        help="Record the A/A of START_ID void-by-defect (one aa-invalidation ledger row naming "
        "--cause), then exit (no cycle): an open start reads as closed, its canary files but an "
        "open live trial's are removed, and its result's design effects size nothing; the next "
        "writing cycle voids every live trial sized on it (open, or won with its row pending), "
        "irreversibly, open start or closed. Refused "
        "with exit 16 and a named reason; the open start without --confirm-open-aa refused "
        "with exit 17; takes no --dry-run.",
    )
    parser.add_argument(
        "--cause",
        default=None,
        help="With --aa-invalidate: the defect that voids the A/A.",
    )
    parser.add_argument(
        "--confirm-open-aa",
        action="store_true",
        help="With --aa-invalidate: confirm invalidating the OPEN start, which irreversibly "
        "closes the running A/A. A closed start needs no confirmation.",
    )
    parser.add_argument(
        "--approve-trial",
        default=None,
        metavar="TRIAL_KEY",
        help="Show an open live trial's exact canary text and record the owner's approval of "
        "it, then exit (no cycle). Needs an interactive terminal outside any agent session; "
        "until approved the trial stage writes no canary for the trial. Refused with exit 18.",
    )
    args = parser.parse_args(argv)

    if args.approve_trial is not None:
        # Answered BEFORE the pause gate: its clean exit 0 would read as a recorded approval.
        return approve_trial(args.approve_trial)

    if args.aa_start:
        if args.dry_run:
            parser.error("--aa-start writes the ledger; it takes no --dry-run")
        # Answered BEFORE the pause gate: its clean exit 0 would read as a started A/A.
        return start_aa(args.agents_dir)

    if args.aa_invalidate is not None:
        if args.dry_run:
            parser.error("--aa-invalidate writes the ledger; it takes no --dry-run")
        # Answered BEFORE the pause gate: its clean exit 0 would read as a recorded invalidation.
        return invalidate_aa(
            args.aa_invalidate, args.cause or "", is_confirmed=args.confirm_open_aa
        )

    if args.backfill_unadjudicated:
        if args.reports_dir is None:
            parser.error("--backfill-unadjudicated requires --reports-dir")
        # Answered BEFORE the pause gate: its clean exit 0 would read as a committed run.
        return backfill_unadjudicated_proposals(args.reports_dir)

    if args.reject_parked and not args.parked_pattern_guard:
        parser.error("--reject-parked requires --parked-pattern-guard")

    if args.parked_pattern_guard:
        # Answered BEFORE the pause gate: the gate's clean exit 0 with empty stdout would
        # read as a verdict. The caller holds the apply lock the updater also takes.
        return _emit_parked_pattern_guard(sys.stdin.read(), reject_parked=args.reject_parked)

    if args.removal_evidence:
        # Answered BEFORE the pause gate below: this arm is a read-only query
        # that writes nothing, and returning the gate's clean exit 0 here would
        # hand the apply path an empty verdict it would (correctly, but for the
        # wrong reason) fail closed on.
        if args.target is None:
            parser.error("--removal-evidence requires --target")
        return _emit_removal_evidence(sys.stdin.read(), args.target)

    # Decision-to-run gate (T10): an in-flight Glass Atrium update holds the
    # pause flag while it swaps files — cooperatively SUSPEND ALL daemon work
    # (generate / regenerate-stale / backfill) for this invocation so nothing
    # races the file swap. A clean exit 0 (NOT a failure — daemon-cycle.sh folds
    # only non-zero into a DEGRADED run). A stale flag is TTL-cleared inside
    # is_pause_active so a crashed updater can never freeze the daemon forever.
    if HAS_PAUSE_LIB and _update_is_pause_active():
        sys.stderr.write(
            "[daemon-cycle] update in progress (pause flag held) — "
            "skipping this invocation (exit 0)\n"
        )
        return 0

    if args.backfill_auth_mislabel:
        try:
            backfilled = backfill_auth_mislabeled_proposals(dry_run=args.dry_run)
        except Exception as exc:  # noqa: BLE001 — loud-fail: named exit code
            sys.stderr.write(
                f"[daemon-cycle] P2c backfill aborted: {type(exc).__name__}: "
                f"{str(exc)[:200]}\n"
            )
            return ExitCode.BACKFILL_PG
        sys.stdout.write(json.dumps(backfilled, ensure_ascii=False, indent=2) + "\n")
        return 0

    if args.proposal_id is not None and not args.regenerate_stale:
        parser.error("--proposal-id requires --regenerate-stale")

    if args.regenerate_stale and args.proposal_id is not None:
        # Single-proposal: one structured JSON object to stdout (machine),
        # human text already went to stderr. Exit code: 0 on a clean
        # determination (regenerated/already_applied), 1 on
        # invalid/unrecoverable/in_trial (a refusal, no UPDATE),
        # ExitCode.DAEMON_CONFIG_INVALID on a rejected
        # pre_verify_* knob — checked before any PG read and still answered with
        # the one stdout object, because the caller reads `.action`, not the code.
        knob_errors = _get_knob_errors("pre_verify")
        if knob_errors:
            _write_knob_fatal_lines(knob_errors)
            refused = SingleRegenResult(
                proposal_id=args.proposal_id,
                action="unrecoverable",
                preverify_passed=None,
                preverify_axes=None,
                reason=_get_knob_reason(knob_errors),
            )
            sys.stdout.write(
                json.dumps(refused.to_payload(), ensure_ascii=False, indent=2) + "\n"
            )
            return ExitCode.DAEMON_CONFIG_INVALID
        single = regenerate_single_proposal(
            args.proposal_id,
            agents_dir=args.agents_dir,
            dry_run=args.dry_run,
            skip_pre_verify=args.skip_pre_verify_single,
        )
        sys.stdout.write(
            json.dumps(single.to_payload(), ensure_ascii=False, indent=2) + "\n"
        )
        return 0 if single.action in {"regenerated", "already_applied"} else 1

    if args.regenerate_stale:
        results = regenerate_stale_proposals(
            agents_dir=args.agents_dir, dry_run=args.dry_run
        )
        sys.stdout.write(json.dumps(results, ensure_ascii=False, indent=2) + "\n")
        return 0

    # Ungated by --dry-run / --skip-haiku → a preflight dry run surfaces a rejected knob too
    knob_errors = _get_knob_errors("worker", "pre_verify")
    if knob_errors:
        _write_knob_fatal_lines(knob_errors)
        return ExitCode.DAEMON_CONFIG_INVALID

    skip_loop_emit = args.skip_loop_emit or args.dry_run
    try:
        report = run_cycle(
            limit=args.limit,
            log_path=args.log_path,
            agents_dir=args.agents_dir,
            skip_haiku=args.skip_haiku or args.dry_run,
            skip_pre_verify=args.skip_pre_verify or args.skip_haiku or args.dry_run,
            skip_loop_emit=skip_loop_emit,
        )
    except InstallRefusedError as exc:
        # no report emitted → the wrapper's PG push has no refused cycle to record
        sys.stderr.write(
            f"[daemon-cycle] FATAL: writing cycle refused before any stage — {exc}; "
            f"exit {int(ExitCode.CYCLE_INSTALL_REFUSED)}\n"
        )
        return ExitCode.CYCLE_INSTALL_REFUSED

    payload = render_report_json(report)

    if args.out is not None:
        emit_report(report, args.out)
        sys.stderr.write(f"[daemon-cycle] wrote {args.out}\n")
    else:
        sys.stdout.write(payload + "\n")

    alert_spend_cap(report)
    # Outage code wins: an auth outage rejects every patch → a co-occurring regression is its consequence
    if derive_cost_guard_state(report) == "infra_fault":
        alert_auth_outage(report, skip_loop_emit=skip_loop_emit)
        return ExitCode.AUTH_OUTAGE

    # Non-clean exit on a systemic zero-output regression (Loud-Fail). The
    # daemon-cycle.sh wrapper folds any non-zero rc into a DEGRADED run, so an
    # unattended launchd run no longer masks a multi-day regression as success.
    if report.cycle_status == "regression":
        return ExitCode.CYCLE_REGRESSION

    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main(sys.argv[1:]))
