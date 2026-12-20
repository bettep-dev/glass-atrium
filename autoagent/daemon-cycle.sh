#!/usr/bin/env bash
# AutoAgent daemon entry — pre-verify pipeline + aggregator.
#
# Invoked once per /loop wakeup. Runs stages in sequence; each is independent
# (one stage's failure logs but does not abort the next):
#
#   0. backfill     — head stage, every mode: while pending (completion record
#                     absent or re-arm marker present in the reports dir), run
#                     daemon_cycle.py --backfill-unadjudicated under .apply-lock.
#   0b.retire       — every mode but --backfill-only: the launcher's
#                     retire-launchd-jobs routine retires the long-running
#                     daemon jobs while any of their residue remains.
#   1. cycle        — pattern → outcomes → Haiku patch → classification →
#                     pre-verify (4-axis review per body-auto patch) → JSON.
#                     Pre-verify is embedded inside the cycle stage so each
#                     patch carries its `pre_verify_passed`/`approval_tier`
#                     fields by the time it lands in the JSON report.
#   2. pre-verify   — banner-only stub; the real gate runs inside the cycle
#                     stage. Exists so external callers have a named stage.
#   2b.regen-stale  — batch sweep: re-derive each stale pending proposal's diff
#                     against the current agent file (difflib, no Haiku cost) +
#                     pre-verify gate validate + UPDATE proposed_diff only. Runs BETWEEN
#                     pg-push and apply in `full` mode so the same cycle's apply
#                     drains the freshened rows — prevents stale proposals from
#                     fossilizing as pending forever.
#   3. apply        — read today's JSON, auto-apply only patches whose
#                     pre_verify_passed=true with git WIP+APPLY commits.
#                     Unverified patches stay in the PG pending queue.
#   4. aggregate    — scan outcomes/ since last state mtime, append patterns to
#                     core-learning-log.md + feedback clusters.
#
# Usage:
#     daemon-cycle.sh                     # full cycle (default): cycle+pre-verify+apply+aggregate
#     daemon-cycle.sh --cycle-only        # M3+M4+pre-verify only (legacy behavior)
#     daemon-cycle.sh --pre-verify-only   # banner only — pre-verify runs inside cycle
#     daemon-cycle.sh --apply-only        # M5 only (against today's existing JSON)
#     daemon-cycle.sh --regression-only   # DEPRECATED no-op — emits warning, exits 0
#     daemon-cycle.sh --aggregate-only    # learning-aggregator.py only
#     daemon-cycle.sh --backfill-only     # backfill head stage only, pending forced;
#                                         # exits with its rc, nothing after it runs
#     daemon-cycle.sh --full-cycle        # explicit alias for default
#     daemon-cycle.sh --dry-run           # propagate dry-run to all stages
#                                         # (also implies --skip-pre-verify on cycle stage)
#     daemon-cycle.sh --limit N           # per-cycle agent cap (N>0 caps, 0 = unbounded;
#                                         # default: daemon-config.json cycle_max_agents)
#     daemon-cycle.sh --apply-limit N     # per-cycle apply cap
#                                         # (default 0 = unbounded, drain all; N>0 caps)
#     daemon-cycle.sh --out PATH          # atomic JSON write to PATH
#                                         # (otherwise → daemon-reports/<date>.json)
#
# JSON is written via --out internally. All human-readable per-stage status
# lines go to STDERR (`>&2`), NOT stdout — STDOUT carries no status. The
# canonical run log is the scheduler-redirected sink (the launchd plist's
# StandardOutPath/StandardErrorPath and the systemd unit's StandardOutput/
# StandardError both point at ~/.glass-atrium/logs/autoagent-daemon-loop.log),
# NOT a separate phantom file. Inspect that single sink for a run trace.
#
# Exit codes:
#     0 — all dispatched stages succeeded (clean cycle)
#     1 — partial failure: the cycle completed but at least one dispatched stage
#         returned non-zero (degraded run — each stage is independent and logs
#         its own rc, but the aggregate surfaces here so launchd/monitoring can
#         distinguish a degraded cycle from a clean one)
#     2 — argument error / unknown stage mode
#     3 — python3 not found on PATH, or the interpreter resolver (scripts/lib/ga-python.sh) missing
#     4 — claude binary not found on PATH/known locations
#     130 / 143 — INT / TERM while the backfill stage holds .apply-lock (released first)

set -euo pipefail
IFS=$'\n\t'

# -- Resolve absolute path to `claude` CLI ---------------------------------
# daemon_cycle.py reads AUTOAGENT_CLAUDE_BIN (default "claude") and subprocess-
# invokes it. Under launchd-spawned env, PATH may lack /opt/homebrew/bin or
# /usr/local/bin → bare `claude` → ENOENT → cycle falsely reports PARTIAL.
# Export an absolute path with a loud-fail fallback chain so daemon_cycle.py +
# inline subshells see it regardless of inherited PATH.
# Loud-fail: no swallowing on the detection path; missing binary = exit 4
# (precondition violation) + stderr + log surface for monitor alerting.
if [[ -z "${AUTOAGENT_CLAUDE_BIN:-}" ]]; then
    # Prefer PATH resolution if claude is on PATH; otherwise try known
    # install locations in priority order (Homebrew Apple Silicon →
    # Homebrew Intel → manual install).
    if command -v claude >/dev/null 2>&1; then
        AUTOAGENT_CLAUDE_BIN="$(command -v claude)"
    elif [[ -x /opt/homebrew/bin/claude ]]; then
        AUTOAGENT_CLAUDE_BIN="/opt/homebrew/bin/claude"
    elif [[ -x /usr/local/bin/claude ]]; then
        AUTOAGENT_CLAUDE_BIN="/usr/local/bin/claude"
    else
        printf '[daemon-cycle] FATAL: claude binary not found on PATH or known locations (PATH=%s)\n' \
            "${PATH}" >&2
        printf '[daemon-cycle] FATAL: tried command -v claude, /opt/homebrew/bin/claude, /usr/local/bin/claude\n' >&2
        exit 4
    fi
fi
# Re-export for daemon_cycle.py + any subshell (curl/jq/inline) downstream.
# `CLAUDE_BIN` alias preserved for any shell-side caller that expects the
# shorter name (no current caller, but cheap to provide).
export AUTOAGENT_CLAUDE_BIN
export CLAUDE_BIN="${AUTOAGENT_CLAUDE_BIN}"

# -- Headless claude auth (launchd keychain-bypass) ------------------------
# A launchd-spawned `claude -p` (non-GUI session) authenticating ONLY via the
# GUI macOS Keychain OAuth item returns 401; the env token bypasses it. Read
# the 0600 secrets file (render-claude-auth.sh output) with the lib's
# non-exporting loader. Absent file → loud WARN + keychain fallback. The lib
# is resolved relative to ~/.glass-atrium/scripts/lib (the canonical store) since
# daemon-cycle.sh's own dir has no shared lib.
# The token is held in an unexported variable (CLAUDE_AUTH_TOKEN_HELD) and handed to the two
# daemon_cycle.py stages that make `claude -p` calls (claude_auth_run), never exported to every
# child: psql, curl, the apply script, the aggregator and the doctor run without it. daemon_cycle.py in
# turn takes it out of its own environment and adds it to the claude call alone.
CLAUDE_AUTH_ENV_LIB="${HOME}/.glass-atrium/scripts/lib/claude-auth-env.sh"
if [[ -f "${CLAUDE_AUTH_ENV_LIB}" ]]; then
    # Runtime-resolved HOME-anchored path, not statically followable; the `-f`
    # guard above already gates the source. SC1090 (non-constant source) +
    # SC1091 (file-not-found at lint time) are both expected here.
    # shellcheck disable=SC1090,SC1091
    . "${CLAUDE_AUTH_ENV_LIB}"
    claude_auth_load_token
else
    printf '[daemon-cycle] WARN: claude-auth-env lib missing (%s) — keychain auth only\n' \
        "${CLAUDE_AUTH_ENV_LIB}" >&2
    # No lib → no secrets file read. A token the environment already carries is still held, not
    # left exported, so every other child still runs without it.
    CLAUDE_AUTH_TOKEN_HELD="${CLAUDE_CODE_OAUTH_TOKEN:-}"
    unset CLAUDE_CODE_OAUTH_TOKEN
    claude_auth_run() {
        if [[ -n "${CLAUDE_AUTH_TOKEN_HELD}" ]]; then
            CLAUDE_CODE_OAUTH_TOKEN="${CLAUDE_AUTH_TOKEN_HELD}" "$@"
        else
            "$@"
        fi
    }
fi

# -- Glass Atrium (GA) single-monorepo git target --------------------------
# ~/.claude/{agents,rules,...} are facade dirs whose files symlink → ~/.glass-atrium.
# The self-improvement loop MUST commit into the GA monorepo (~/.glass-atrium/.git),
# NOT the orphaned per-subdir facade repos.
# Export the GA target env so daemon-apply.sh (invoked by run_apply_stage WITHOUT
# --agents-dir) resolves the GA repo by default. Only AGENTS_DIR reaches the apply:
# daemon-apply.sh derives GIT_ROOT + the git-apply --directory subdir (agents/) from
# it alone and reads neither of the two below from the env. Those two are consumed by
# daemon_cycle._resolve_apply_git_scope, the cycle gate's mirror of that same scope.
# Explicit here (not just relying on the apply-side default) so the git target is
# discoverable at the pipeline entry point.
export AUTOAGENT_AGENTS_DIR="${AUTOAGENT_AGENTS_DIR:-${HOME}/.glass-atrium/agents}"
export AUTOAGENT_GIT_ROOT="${AUTOAGENT_GIT_ROOT:-${HOME}/.glass-atrium}"
export AUTOAGENT_GIT_PATHSPEC="${AUTOAGENT_GIT_PATHSPEC:-agents/}"

# -- Resolve script + module paths -----------------------------------------
# Self-resolution: launchd now invokes this script at its store path
# (~/.glass-atrium/autoagent/daemon-cycle.sh) — autoagent/ is consumed in place,
# the ~/.claude/autoagent farm is gone. The walk stays defensive: if BASH_SOURCE
# ever arrives through a symlink, bash never dereferences a file-level symlink,
# so a bare dirname(BASH_SOURCE) would be the link dir, not the real siblings
# (daemon_cycle.py, daemon-apply.sh). Walk the symlink chain in pure bash
# (readlink -f is GNU-only; python3 is not verified until later — exit-3 check).
# Precedent: glass-atrium resolve_self.
resolve_self() {
    local src="${BASH_SOURCE[0]}" dir
    while [[ -L "${src}" ]]; do
        dir="$(cd -- "$(dirname -- "${src}")" >/dev/null 2>&1 && pwd -P)"
        src="$(readlink -- "${src}")"
        [[ "${src}" != /* ]] && src="${dir}/${src}"
    done
    cd -- "$(dirname -- "${src}")" >/dev/null 2>&1 && pwd -P
}
SCRIPT_DIR="$(resolve_self)"
PY_MODULE="${SCRIPT_DIR}/daemon_cycle.py"
APPLY_SH="${SCRIPT_DIR}/daemon-apply.sh"
# DEPRECATED: daemon-regression.sh archived. Variable kept for backward-compat
# with --regression-only callers (now a no-op stub) so external references don't error.
REGRESSION_SH="${SCRIPT_DIR}/archive/daemon-regression-deprecated-2026-05-02.sh"
# Store-root form (same convention as CLAUDE_AUTH_ENV_LIB): hooks are consumed in
# place from the store — ~/.claude/hooks is no longer farmed.
AGGREGATOR_PY="${HOME}/.glass-atrium/hooks/learning-aggregator.py"
# The harness entry point sits at the store root, one level above this driver's own dir. Resolved
# from SCRIPT_DIR and NOT from HOME, so a driver running out of a fixture tree reaches that tree's
# entry point instead of the live install's.
DOCTOR_ENTRY="${SCRIPT_DIR%/*}/glass-atrium"

if [[ ! -f "${PY_MODULE}" ]]; then
    printf '[daemon-cycle] FATAL: missing %s\n' "${PY_MODULE}" >&2
    exit 2
fi

# -- Parse CLI args --------------------------------------------------------

# LIMIT_GIVEN=0 → no --limit reaches the module, which then reads AUTOAGENT_AGENT_LIMIT, else
# daemon-config.json cycle_max_agents (default 5). An explicit 0, by AUTOAGENT_DAEMON_LIMIT
# or --limit, still means unbounded.
LIMIT="${AUTOAGENT_DAEMON_LIMIT:-}"
LIMIT_GIVEN=0
if [[ -n "${LIMIT}" ]]; then
    LIMIT_GIVEN=1
fi
# Default 0 = unbounded → drain the ENTIRE eligible pending backlog each run.
# 0 maps to daemon-apply.sh's own LIMIT=0 unbounded semantics.
# AUTOAGENT_APPLY_LIMIT env override + --apply-limit N CLI still cap when N>0.
APPLY_LIMIT="${AUTOAGENT_APPLY_LIMIT:-0}"
DRY_RUN=0
OUT_PATH=""
EXTRA_ARGS=()
STAGE_MODE="full"  # full | cycle | apply | regression | aggregate | backfill
# Tracks whether the `full` dispatch already ran run_pg_push_stage (between
# cycle and apply) so the tail does NOT push a second time.
FULL_MODE_PG_PUSHED=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --limit)
            LIMIT="${2:?--limit requires a value}"
            LIMIT_GIVEN=1
            shift 2
            ;;
        --limit=*)
            LIMIT="${1#--limit=}"
            LIMIT_GIVEN=1
            shift
            ;;
        --apply-limit)
            APPLY_LIMIT="${2:?--apply-limit requires a value}"
            shift 2
            ;;
        --apply-limit=*)
            APPLY_LIMIT="${1#--apply-limit=}"
            shift
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --out)
            OUT_PATH="${2:?--out requires a value}"
            shift 2
            ;;
        --out=*)
            OUT_PATH="${1#--out=}"
            shift
            ;;
        --skip-haiku)
            EXTRA_ARGS+=("--skip-haiku")
            shift
            ;;
        --full-cycle)
            STAGE_MODE="full"
            shift
            ;;
        --cycle-only)
            STAGE_MODE="cycle"
            shift
            ;;
        --apply-only)
            STAGE_MODE="apply"
            shift
            ;;
        --regression-only)
            STAGE_MODE="regression"
            shift
            ;;
        --aggregate-only)
            STAGE_MODE="aggregate"
            shift
            ;;
        --backfill-only)
            STAGE_MODE="backfill"
            shift
            ;;
        -h|--help)
            sed -n '2,49p' "${BASH_SOURCE[0]}"
            exit 0
            ;;
        *)
            printf '[daemon-cycle] FATAL: unknown arg: %s\n' "$1" >&2
            exit 2
            ;;
    esac
done

# Validate limits.
if [[ "${LIMIT_GIVEN}" -eq 1 ]] && ! [[ "${LIMIT}" =~ ^[0-9]+$ ]]; then
    printf '[daemon-cycle] FATAL: --limit must be a non-negative integer, 0=unbounded (got %s)\n' \
        "${LIMIT}" >&2
    exit 2
fi
if ! [[ "${APPLY_LIMIT}" =~ ^[0-9]+$ ]]; then
    printf '[daemon-cycle] FATAL: --apply-limit must be a non-negative integer (got %s)\n' \
        "${APPLY_LIMIT}" >&2
    exit 2
fi

# -- Resolve output destination --------------------------------------------

CYCLE_DATE="$(date -u +%Y-%m-%d)"
CYCLE_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# This run's nonce: the cycle stage writes it into its report and the PG push ingests a report only
# when it carries it — a report this run did not write (an earlier run's, or one another process put
# at the dated path) never reaches the database. 32 random bytes as hex; od is POSIX. None drawn →
# empty, named: the cycle still runs and this run pushes nothing (run_pg_push_stage).
# GA-ABSORB[handled@the 64-hex guard below]: a failed draw leaves the nonce empty, which the guard names on stderr
RUN_NONCE="$(od -An -N32 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' 2>/dev/null)" || RUN_NONCE=""
if ! [[ "${RUN_NONCE}" =~ ^[0-9a-f]{64}$ ]]; then
    RUN_NONCE=""
    printf '[daemon-cycle] WARN: no run nonce could be drawn from /dev/urandom — this run pushes no report\n' >&2
fi
REPORTS_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/daemon-reports"
DEFAULT_REPORT_PATH="${REPORTS_DIR}/autoagent-${CYCLE_DATE}.json"

if [[ "${DRY_RUN}" -eq 1 ]]; then
    OUT_PATH="${OUT_PATH:-/tmp/autoagent-daemon-cycle-${CYCLE_DATE}.dryrun.json}"
    # the module's own no-write flag: --skip-haiku alone still runs its writing stages
    EXTRA_ARGS+=("--dry-run")
else
    OUT_PATH="${OUT_PATH:-${DEFAULT_REPORT_PATH}}"
fi

# -- Locate python3 --------------------------------------------------------

# ga_autoagent_python_bin (scripts/lib/ga-python.sh): AUTOAGENT_PYTHON_BIN when set, else the
# install's pinned environment when it has one, else python3 — the same call the apply stage and
# `glass-atrium approve-trial` make. The cycle, its PG writers and the aggregator import psycopg,
# which a plain python3 finds only when the packages live in the user site. The resolver ships with
# every install; readability checked first so its absence is a named line, not a bare failed source.
if [[ ! -r "${SCRIPT_DIR}/../scripts/lib/ga-python.sh" ]]; then
    printf '[daemon-cycle] FATAL: cannot source the interpreter resolver %s\n' "${SCRIPT_DIR}/../scripts/lib/ga-python.sh" >&2
    exit 3
fi
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/ga-python.sh
. "${SCRIPT_DIR}/../scripts/lib/ga-python.sh"
PYTHON_BIN="$(ga_autoagent_python_bin)"
if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
    printf '[daemon-cycle] FATAL: %s not found on PATH\n' "${PYTHON_BIN}" >&2
    exit 3
fi

# -- Stage runners ---------------------------------------------------------

# Each stage runs with `set +e` locally so a non-zero exit doesn't abort the
# pipeline — we capture and report it instead.

run_cycle_stage() {
    local rc=0
    local args=("--out" "${OUT_PATH}")
    if [[ "${LIMIT_GIVEN}" -eq 1 ]]; then
        args+=("--limit" "${LIMIT}")
    fi
    if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
        args+=("${EXTRA_ARGS[@]}")
    fi
    AUTOAGENT_RUN_NONCE="${RUN_NONCE}" \
        claude_auth_run "${PYTHON_BIN}" "${PY_MODULE}" ${args[@]+"${args[@]}"} || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[daemon-cycle] stage=cycle rc=0 report=%s\n' "${OUT_PATH}" >&2
    else
        printf '[daemon-cycle] stage=cycle rc=%d FAILED\n' "${rc}" >&2
    fi
    return "${rc}"
}

run_apply_stage() {
    if [[ ! -x "${APPLY_SH}" ]]; then
        # A stage that could not run is NOT a stage that ran cleanly: the rc alone cannot tell the
        # two apart, so the composed run status read `ok` for the mode-644 incident this branch
        # covers. The condition travels in its own flag and reaches the operator as a distinct
        # composed token; the rc stays 0 so an install that legitimately ships without the script
        # is a standing warn rather than a permanently degraded exit.
        local why="not executable"
        if [[ ! -e "${APPLY_SH}" ]]; then
            why="absent"
        fi
        APPLY_UNAVAILABLE=1
        printf '[daemon-cycle] stage=apply UNAVAILABLE: %s %s — composing status=%s\n' \
            "${APPLY_SH}" "${why}" "${APPLY_STATUS_UNAVAILABLE_LABEL}" >&2
        return 0
    fi
    local rc=0
    local args=("--limit" "${APPLY_LIMIT}" "--report" "${OUT_PATH}")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        args+=("--dry-run")
    fi
    "${APPLY_SH}" ${args[@]+"${args[@]}"} || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[daemon-cycle] stage=apply rc=0\n' >&2
    else
        printf '[daemon-cycle] stage=apply rc=%d (continuing)\n' "${rc}" >&2
    fi
    return "${rc}"
}

# regenerate-stale batch sweep: re-derive EVERY stale pending proposal's
# diff against the current agent file (difflib — no Haiku cost), validate through
# the pre-verify gate, UPDATE only proposed_diff (does NOT apply — the SAME cycle's apply
# stage drains the freshened rows next). Without this stage, apply-classification
# proposals that went stale (needs_regen) fossilize as pending forever — apply
# would re-skip them every cycle on a stale-diff mismatch.
# In `full` mode runs between run_pg_push_stage and run_apply_stage
# (cycle → pg-push → regenerate-stale → apply) so prior-cycle stale rows get
# fresh diffs that THIS cycle's apply then drains. Mirrors run_apply_stage's
# rc-capture-and-CONTINUE posture — a sweep failure logs + continues to apply
# (the python side loud-fails/re-raises its own PG errors, surfacing via the
# captured rc here).
run_regenerate_stale_stage() {
    local rc=0
    local args=("--regenerate-stale")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        args+=("--dry-run")
    fi
    claude_auth_run "${PYTHON_BIN}" "${PY_MODULE}" ${args[@]+"${args[@]}"} || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[daemon-cycle] stage=regenerate-stale rc=0\n' >&2
    else
        printf '[daemon-cycle] stage=regenerate-stale rc=%d (continuing)\n' "${rc}" >&2
    fi
    return "${rc}"
}

run_regression_stage() {
    if [[ ! -x "${REGRESSION_SH}" ]]; then
        printf '[daemon-cycle] stage=regression SKIP: %s not executable\n' "${REGRESSION_SH}" >&2
        return 0
    fi
    local rc=0
    local args=()
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        args+=("--dry-run")
    fi
    "${REGRESSION_SH}" ${args[@]+"${args[@]}"} || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[daemon-cycle] stage=regression rc=0\n' >&2
    else
        printf '[daemon-cycle] stage=regression rc=%d (continuing)\n' "${rc}" >&2
    fi
    return "${rc}"
}

# PG_PUSH: OUT_PATH(daily JSON) → core.daemon_runs + core.daemon_run_payload +
# per-patch UPSERT into core.autoagent_proposals.
# Produce-before-consume ordering: the proposals UPSERT MUST run BEFORE
# run_apply_stage so daemon-apply.sh's PG backlog drain (auto-tier + pending)
# sees the same-cycle rows; otherwise same-cycle proposals are absent at apply
# time → 0 applied within their own cycle. In `full` mode sequenced
# cycle → pg-push → apply → aggregate; other modes call it at the tail.
# runs/payload writes read OUT_PATH's already-final stats (apply never mutates
# OUT_PATH), so moving the helper earlier is behavior-preserving for them.
# Skip on dry-run + when the report file is absent or 0-byte (cycle failed), and when the report does
# not carry this run's nonce (RUN_NONCE): a dispatch whose cycle stage wrote nothing — --apply-only,
# --aggregate-only, a cycle that failed before its write — never ingests the day's report, which an
# earlier run or another process left at the dated path. The push reads a private copy of the report
# taken when its nonce is checked.
# The helper attempts every write (never blocks the daemon) but now EXITS
# NON-ZERO when a write fails (DB down); that rc is returned here so the caller
# folds it into PIPELINE_RC and a DB-down cycle surfaces as degraded (DF-16). A
# skip (dry-run / absent report) returns 0 — nothing was pushed, nothing failed.
# snapshot_run_report DEST — copy OUT_PATH to DEST when it is a regular file holding one JSON object
# whose run_nonce is this run's; non-zero otherwise. The copy is what the push reads, so the file at
# the dated path cannot change between this check and the ingest.
snapshot_run_report() {
    "${PYTHON_BIN}" -I -S - "${OUT_PATH}" "$1" "${RUN_NONCE}" <<'PY'
import json, os, stat, sys
src, dest, nonce = sys.argv[1:4]
fd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW)
with os.fdopen(fd, "rb") as handle:
    info = os.fstat(handle.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise SystemExit("not a regular file")
    raw = handle.read()
report = json.loads(raw.decode("utf-8"))
if not isinstance(report, dict) or report.get("run_nonce") != nonce:
    raise SystemExit("run_nonce is not this run's")
out = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(out, "wb") as handle:
    handle.write(raw)
# the push records the report's mtime as its source mtime → the copy keeps it
os.utime(dest, ns=(info.st_atime_ns, info.st_mtime_ns))
PY
}

# delete_push_snapshot SNAPSHOT SNAPSHOT_DIR — remove this run's private report copy and its mktemp
# directory. The delete passes the shared path guard; when the guard cannot be loaded the copy stays
# and stderr names it.
delete_push_snapshot() {
    local snapshot="$1" snapshot_dir="$2"
    # shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
    if [[ -r "${SCRIPT_DIR}/../scripts/lib/path-guard.sh" ]] && . "${SCRIPT_DIR}/../scripts/lib/path-guard.sh"; then
        # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
        if ga_guard_path "${snapshot}"; then rm -f -- "${snapshot:?}"; fi
    else
        printf '[daemon-cycle] PG_PUSH WARN: the shared path guard could not be loaded — the private report copy stays at %s\n' \
            "${snapshot}" >&2
    fi
    rmdir -- "${snapshot_dir}" 2>/dev/null || true # GA-ABSORB[benign]: teardown of a mktemp dir that may already be gone or still hold the kept copy
}

run_pg_push_stage() {
    local pg_push_py="${HOME}/.glass-atrium/scripts/_pg_push_autoagent_cycle.py"
    local pg_rc=0 snapshot_dir="" snapshot=""
    if [[ "${DRY_RUN}" -eq 0 && -s "${OUT_PATH}" && -f "${pg_push_py}" ]]; then
        if [[ -z "${RUN_NONCE}" ]]; then
            printf '[daemon-cycle] PG_PUSH SKIP reason=no_run_nonce out=%s\n' "${OUT_PATH}" >&2
            return 0
        fi
        if ! snapshot_dir="$(mktemp -d "${TMPDIR:-/tmp}/autoagent-push.XXXXXX")"; then
            printf '[daemon-cycle] PG_PUSH SKIP reason=no_snapshot_dir out=%s\n' "${OUT_PATH}" >&2
            return 1
        fi
        # the copy keeps the report's own name: the push records its basename as the source file
        snapshot="${snapshot_dir}/${OUT_PATH##*/}"
        if ! snapshot_run_report "${snapshot}" 2>/dev/null; then # GA-ABSORB[handled@PG_PUSH SKIP not_this_run]: the status is branched on and the skip is named on stderr
            # not this run's report (or unreadable): nothing pushed, nothing failed
            printf '[daemon-cycle] PG_PUSH SKIP reason=not_this_run out=%s — the report does not carry this run'"'"'s nonce; it is never ingested\n' \
                "${OUT_PATH}" >&2
            delete_push_snapshot "${snapshot}" "${snapshot_dir}"
            return 0
        fi
        printf '[daemon-cycle] PG_PUSH start out=%s date=%s started=%s\n' \
            "${OUT_PATH}" "${CYCLE_DATE}" "${CYCLE_STARTED_AT}" >&2
        OUT_PATH="${snapshot}" \
            CYCLE_DATE="${CYCLE_DATE}" \
            CYCLE_STARTED_AT="${CYCLE_STARTED_AT}" \
            "${PYTHON_BIN}" "${pg_push_py}" || pg_rc=$?
        delete_push_snapshot "${snapshot}" "${snapshot_dir}"
        printf '[daemon-cycle] PG_PUSH end rc=%d\n' "${pg_rc}" >&2
    else
        # skip reason — 5 fields: DRY_RUN flag / OUT_PATH presence / file size / helper presence / OUT_PATH
        local out_size_label="missing"
        if [[ -e "${OUT_PATH}" ]]; then
            if [[ -s "${OUT_PATH}" ]]; then
                out_size_label="nonzero"
            else
                out_size_label="empty"
            fi
        fi
        local helper_label="missing"
        if [[ -f "${pg_push_py}" ]]; then
            helper_label="present"
        fi
        printf '[daemon-cycle] PG_PUSH SKIP dry=%d out_size=%s helper=%s out=%s\n' \
            "${DRY_RUN}" "${out_size_label}" "${helper_label}" "${OUT_PATH}" >&2
    fi
    return "${pg_rc}"
}

# PG_RUN_ROW: the run record of a dispatch whose cycle stage writes no report (--apply-only,
# --aggregate-only). Those modes never push the day's report (its nonce is not this run's), so
# without this the day could have no core.daemon_runs row at all and the apply-health compose that
# follows an apply-only run would match nothing. The helper's --run-row-only mode reads no report and
# sends one ensure_daemon_run op: a row with zero patch counts, status ok and a notes line naming the
# stage, inserted only when the date has none — a row an earlier writing run left keeps its
# patch-generation verdict, and the compose folds apply health into that row. Never a payload, a
# proposal or a pre-registration. Same skip rules as the push (dry run, helper absent) and the same
# rc contract: a failed write returns non-zero for the caller to fold into PIPELINE_RC.
run_pg_run_row_stage() {
    local pg_push_py="${HOME}/.glass-atrium/scripts/_pg_push_autoagent_cycle.py" rc=0
    if [[ "${DRY_RUN}" -eq 1 || ! -f "${pg_push_py}" ]]; then
        local helper_label="missing"
        if [[ -f "${pg_push_py}" ]]; then
            helper_label="present"
        fi
        printf '[daemon-cycle] PG_RUN_ROW SKIP dry=%d helper=%s stage=%s\n' \
            "${DRY_RUN}" "${helper_label}" "${STAGE_MODE}" >&2
        return 0
    fi
    printf '[daemon-cycle] PG_RUN_ROW start stage=%s date=%s started=%s\n' \
        "${STAGE_MODE}" "${CYCLE_DATE}" "${CYCLE_STARTED_AT}" >&2
    RUN_ROW_STAGE="${STAGE_MODE}" \
        CYCLE_DATE="${CYCLE_DATE}" \
        CYCLE_STARTED_AT="${CYCLE_STARTED_AT}" \
        "${PYTHON_BIN}" "${pg_push_py}" --run-row-only || rc=$?
    printf '[daemon-cycle] PG_RUN_ROW end rc=%d\n' "${rc}" >&2
    return "${rc}"
}

# Every enum label the compose op's SQL can cast to (`'<label>'::core."DaemonStatus"`), paired with
# the migration that adds it. PostgreSQL resolves that cast when it PLANS the statement, so on a DB
# predating the migration the compose errors on EVERY cycle — a clean apply included — and folds a
# non-zero rc into PIPELINE_RC. A daily false-degraded cycle is no better than the false-green one
# this composition exists to remove, so the stage is coupled to the labels' presence rather than
# shipped uncoupled from its own schema dependency.
# The probe pins the SET, never one member: a DB migrated for an earlier label alone would otherwise
# report the dependency satisfied, and the cycle that composes the NEWER label then fails its cast
# at plan time — which is the same false-green shape, moved one label along. Adding a composable
# token means adding its pair here, so the coupling widens with the vocabulary rather than lagging it.
APPLY_STATUS_ENUM_REQUIRED=(
    "apply_failed:20260802000000_add_daemon_status_apply_failed"
    "apply_unavailable:20260803000000_add_daemon_status_apply_unavailable"
)
# The label composed when the apply stage could not run at all (script absent or non-executable).
APPLY_STATUS_UNAVAILABLE_LABEL="apply_unavailable"
# The required labels as one comma-joined string — the probe's query argument and the notices' text.
APPLY_STATUS_ENUM_LABELS=""
for _pair in "${APPLY_STATUS_ENUM_REQUIRED[@]}"; do
    APPLY_STATUS_ENUM_LABELS="${APPLY_STATUS_ENUM_LABELS:+${APPLY_STATUS_ENUM_LABELS},}${_pair%%:*}"
done
unset _pair
# Emit the dependency verdict as ONE pipe-separated line — `<state>|<labels>|<migrations>` for an
# `IFS='|' read -r` — because the MISSING half has to travel with the verdict: the caller runs this in
# a command substitution, so a global set inside would be discarded with the subshell and the notice
# would name the whole required set instead of the one migration an operator must apply. The
# separator is a NON-whitespace character on purpose: this file's IFS carries no space, and an empty
# trailing field survives only a non-whitespace split.
# State: `present` (EVERY required label in the enum) · `absent` (at least one missing — its
# migration is unapplied) · `unknown` (no psql, or the catalog query itself failed / answered with
# something outside the queried set). The two trailing fields are empty unless the state is `absent`.
# A pg_catalog SELECT is the cheapest probe available and mutates nothing. psql's own stderr is
# deliberately NOT redirected: an unreachable DB stays diagnosable in the daemon log rather than
# collapsing into a bare token. `unknown` is distinct from `absent` because only `absent` is
# evidence — an un-probeable DB must not silently disable the composition.
get_apply_status_enum_state() {
    if ! command -v psql >/dev/null 2>&1; then
        printf 'unknown||\n'
        return 0
    fi
    local pair labels="${APPLY_STATUS_ENUM_LABELS}"
    local probe_out rc=0
    probe_out="$(
        psql -d glass_atrium -v ON_ERROR_STOP=1 -tAq \
            -v "lbls=${labels}" <<'PSQL'
SELECT e.enumlabel
FROM pg_enum e
JOIN pg_type t ON t.oid = e.enumtypid
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'core' AND t.typname = 'DaemonStatus'
  AND e.enumlabel::text = ANY(string_to_array(:'lbls', ','));
PSQL
    )" || rc=$?
    if [[ "${rc}" -ne 0 ]]; then
        printf 'unknown||\n'
        return 0
    fi
    # Intersect the answer with what was asked. A row naming something OUTSIDE the queried set means
    # the probe did not answer the question that was put to it, which is `unknown` (not evidence of
    # absence) — the same distinction the branch below rests on.
    local found="" line
    while IFS= read -r line; do
        line="${line//[[:space:]]/}"
        if [[ -z "${line}" ]]; then
            continue
        fi
        case ",${labels}," in
            *",${line},"*) found="${found:+${found},}${line}" ;;
            *)
                printf 'unknown||\n'
                return 0
                ;;
        esac
    done <<<"${probe_out}"
    local label missing_labels="" missing_migrations=""
    for pair in "${APPLY_STATUS_ENUM_REQUIRED[@]}"; do
        label="${pair%%:*}"
        case ",${found}," in
            *",${label},"*) ;;
            *)
                missing_labels="${missing_labels:+${missing_labels},}${label}"
                missing_migrations="${missing_migrations:+${missing_migrations},}${pair#*:}"
                ;;
        esac
    done
    if [[ -n "${missing_labels}" ]]; then
        printf 'absent|%s|%s\n' "${missing_labels}" "${missing_migrations}"
        return 0
    fi
    printf 'present||\n'
}

# Record the provenance of the apply-health compose. Called on EVERY exit of the stage below.
# The exits that never REACH the compose statement are exactly the ones that recorded nothing: no CASE
# arm runs, so the row's own apply_status_provenance stays absent and this line is the only thing that
# names the reason. Durability differs by exit and is stated rather than implied — on the two exits
# that reach the statement the same value is also on the run row (the helper's CASE writes it), so the
# line is a second surface for a durable fact; on the skipped exits it is the only surface, because
# recording the reason on the row needs a provenance-only write op the helper does not expose (its two
# daemon_runs ops either compose the status or upsert it wholesale, and the wholesale one would erase
# the patch-generation verdict this composition exists to preserve).
record_apply_status_provenance() {
    printf '[daemon-cycle] APPLY_STATUS provenance=%s date=%s\n' "$1" "${CYCLE_DATE}" >&2
}

# Derive the compose provenance from what the helper REPORTED, never from the token this driver SENT.
# The statement's ELSE arm keeps a pre-existing generation verdict and the sent token lands nowhere, so
# a value read off the request would record a compose that never happened — the same silence at one
# remove. The matched-row count cannot discriminate either (1 on BOTH arms, which is why the helper
# reports the arm on a stdout trailer at all). $1 = helper rc · $2 = its captured stdout.
get_compose_provenance() {
    local rc="$1" helper_out="$2" line reported=""
    while IFS= read -r line; do
        case "${line}" in
            provenance=*)
                reported="${line#provenance=}"
                break
                ;;
        esac
    done <<<"${helper_out}"
    if [[ "${rc}" -ne 0 ]]; then
        printf 'unreported:helper_rc_%d\n' "${rc}"
        return 0
    fi
    if [[ -z "${reported}" ]]; then
        # A trailer-less success is a compose that ran and said nothing: a DB predating the provenance
        # column composes the status alone, and a compose matching no row writes nothing at all. Both
        # are unknown outcomes, and naming either after the sent token would assert a value no channel
        # observed.
        printf 'unreported:no_trailer\n'
        return 0
    fi
    printf '%s\n' "${reported}"
}

# APPLY_STATUS: fold the apply stage's outcome INTO the run record's status.
# The run row is written by run_pg_push_stage BEFORE apply runs and its status
# derives solely from per-patch generation errors, so an aborted apply stage
# reached no operator surface at all — a cycle that applied nothing rendered
# green. The driver owns this write, not the apply dispatcher: the dispatcher is
# a pure stage and the driver already holds CYCLE_DATE plus every stage rc.
# The COMPOSITION lives in the helper's SQL (a CASE), because only the database
# knows the patch-generation verdict this driver never sees — a read-then-write
# here would race the very row it is composing. Runs AFTER the tail push so a
# non-full dispatch cannot overwrite the composed value with a pre-apply one.
# A helper/DB failure returns non-zero and is folded into PIPELINE_RC: the cycle
# degrades, it never crashes.
run_apply_status_stage() {
    local helper="${HOME}/.glass-atrium/scripts/_pg_dual_write_daemon.py"
    local rc=0 apply_status="ok" helper_label="present"
    if [[ ! -f "${helper}" ]]; then
        helper_label="missing"
    fi
    if [[ "${DRY_RUN}" -eq 1 || "${helper_label}" == "missing" ]]; then
        printf '[daemon-cycle] APPLY_STATUS SKIP dry=%d helper=%s date=%s\n' \
            "${DRY_RUN}" "${helper_label}" "${CYCLE_DATE}" >&2
        # One exit, two reasons that must not collapse: a dry run DECLINES to write, an absent helper
        # CANNOT. dry-run is tested first because a dry run without the helper installed is still a
        # dry run — the write was never going to happen.
        if [[ "${DRY_RUN}" -eq 1 ]]; then
            record_apply_status_provenance "skipped:dry_run"
        else
            record_apply_status_provenance "skipped:helper_missing"
        fi
        return 0
    fi
    local enum_state="" missing_labels="" missing_migrations="" enum_probe
    enum_probe="$(get_apply_status_enum_state)"
    IFS='|' read -r enum_state missing_labels missing_migrations <<<"${enum_probe}"
    if [[ "${enum_state}" == "absent" ]]; then
        printf '[daemon-cycle] APPLY_STATUS SKIP enum=absent labels=%s migrations=%s date=%s apply_rc=%d — core."DaemonStatus" cannot express the composed value; apply those migrations and the next cycle records apply health\n' \
            "${missing_labels}" "${missing_migrations}" \
            "${CYCLE_DATE}" "${APPLY_RC}" >&2
        # The missing labels travel WITH the value: the reason is not "enum" but which migration is
        # unapplied, and an operator reading the row's absent provenance has no other way to learn it.
        record_apply_status_provenance "skipped:enum_absent:${missing_labels}"
        return 0
    fi
    if [[ "${enum_state}" != "present" ]]; then
        printf '[daemon-cycle] APPLY_STATUS WARN enum=unknown labels=%s — presence unprobeable (psql absent or catalog query failed); composing anyway, a DB predating those migrations degrades this cycle\n' \
            "${APPLY_STATUS_ENUM_LABELS}" >&2
    fi
    # Unavailability outranks the rc: the guard returns 0 for a stage that never ran, so testing the
    # rc first would compose `ok` for exactly the condition this token exists to name.
    if [[ "${APPLY_UNAVAILABLE}" -eq 1 ]]; then
        apply_status="${APPLY_STATUS_UNAVAILABLE_LABEL}"
    elif [[ "${APPLY_RC}" -ne 0 ]]; then
        apply_status="apply_failed"
    fi
    printf '[daemon-cycle] APPLY_STATUS start date=%s apply_rc=%d status=%s\n' \
        "${CYCLE_DATE}" "${APPLY_RC}" "${apply_status}" >&2
    # Stdout is CAPTURED, not discarded: line 1 is the elapsed-milliseconds figure every op returns and
    # the trailer below it names the CASE arm the database actually took. Discarding it is what left a
    # declined compose indistinguishable from a composed one.
    local helper_out=""
    helper_out="$(
        printf '{"op":"compose_daemon_run_apply_status","args":{"daemon_name":"autoagent","run_date":"%s","apply_status":"%s"}}\n' \
            "${CYCLE_DATE}" "${apply_status}" \
            | "${PYTHON_BIN}" "${helper}"
    )" || rc=$?
    record_apply_status_provenance "$(get_compose_provenance "${rc}" "${helper_out}")"
    printf '[daemon-cycle] APPLY_STATUS end rc=%d\n' "${rc}" >&2
    return "${rc}"
}

# aggregate: scan outcomes/ → update core-learning-log.md + feedback-clusters.json.
# STATE_FILE mtime since-filter makes it idempotent (no double-counting a file).
# dry-run skipped — aggregator has no --dry-run flag.
run_aggregate_stage() {
    if [[ ! -f "${AGGREGATOR_PY}" ]]; then
        printf '[daemon-cycle] stage=aggregate SKIP: %s missing\n' "${AGGREGATOR_PY}" >&2
        return 0
    fi
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        printf '[daemon-cycle] stage=aggregate SKIP: dry-run (aggregator has no --dry-run)\n' >&2
        return 0
    fi
    local rc=0
    "${PYTHON_BIN}" "${AGGREGATOR_PY}" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[daemon-cycle] stage=aggregate rc=0\n' >&2
    else
        printf '[daemon-cycle] stage=aggregate rc=%d (continuing)\n' "${rc}" >&2
    fi
    return "${rc}"
}

# Record the doctor verdict into the per-cycle report — the durable channel, since every stage line
# in this driver goes to a run log that evaporates. Returns 0 ALWAYS, and that is the load-bearing
# property: a recording failure is a DURABILITY problem, not a cycle failure, so folding it would
# turn a healthy install into a degraded one on every dispatch that legitimately writes no report
# (--apply-only / --aggregate-only against an absent daily file), stacking a second misleading
# failure on top of whatever the real one was.
# It cannot mask a failing doctor either: run_doctor_stage returns the DOCTOR's rc and the caller
# folds THAT, independently of this function — a red verdict degrades the cycle whether or not it
# reached the report — and the notice below carries the verdict onto the log, so an unrecordable
# verdict is loud rather than lost.
record_doctor_verdict() {
    local verdict="$1" rc="$2" checked_at="" record_rc=0
    if [[ ! -s "${OUT_PATH}" ]]; then
        # Absent and empty are one exit with two reasons that must not collapse: absent is the normal
        # shape of a dispatch that writes no daily report, empty means a report write was truncated.
        local why="empty"
        if [[ ! -e "${OUT_PATH}" ]]; then
            why="absent"
        fi
        printf '[daemon-cycle] stage=doctor RECORD-MISS verdict=%s rc=%d report=%s reason=%s — verdict is on this log only; the cycle rc is unchanged\n' \
            "${verdict}" "${rc}" "${OUT_PATH}" "${why}" >&2
        return 0
    fi
    checked_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    "${PYTHON_BIN}" - "${OUT_PATH}" "${verdict}" "${rc}" "${checked_at}" <<'PY' || record_rc=$?
import json
import os
import sys
import tempfile

path, verdict, rc, checked_at = sys.argv[1:5]
with open(path) as fh:
    report = json.load(fh)
if not isinstance(report, dict):
    raise SystemExit("per-cycle report is not a JSON object: %s" % path)
report["doctor"] = {"verdict": verdict, "rc": int(rc), "checked_at": checked_at}
# Same-directory temp + rename: the report is the durable channel, so a crash mid-write must not
# leave the cycle's own record truncated.
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".doctor-verdict.")
try:
    with os.fdopen(fd, "w") as fh:
        json.dump(report, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, path)
except BaseException:
    if os.path.exists(tmp):
        os.unlink(tmp)
    raise
PY
    if [[ "${record_rc}" -ne 0 ]]; then
        printf '[daemon-cycle] stage=doctor RECORD-FAILED verdict=%s rc=%d report=%s writer_rc=%d — verdict is on this log only; the cycle rc is unchanged\n' \
            "${verdict}" "${rc}" "${OUT_PATH}" "${record_rc}" >&2
        return 0
    fi
    printf '[daemon-cycle] stage=doctor recorded verdict=%s report=%s\n' "${verdict}" "${OUT_PATH}" >&2
    return 0
}

# DOCTOR: the terminal stage. Nothing else on this machine runs the doctor unattended — no scheduled
# job invokes it — so every check it carries reached an operator only when one asked, and the cycle
# is the scheduled carrier that already writes a durable per-cycle report.
# It runs LAST on purpose: apply health is composed and the run row is written before this point, so
# a verdict can never re-label an apply outcome. The doctor is an observability surface, and one that
# reddened the apply loop would be worse than the gap it closes.
# stdout → stderr: the doctor writes its report on stderr but leaves terminal escapes on stdout, and
# this driver's stdout carries no status.
run_doctor_stage() {
    if [[ ! -x "${DOCTOR_ENTRY}" ]]; then
        # Loud, and rc 0: an install shipping without the entry point is a standing warn rather than a
        # permanently degraded cycle, but the reason is named so this stage cannot become the silent
        # failure it was added to remove. A cleared executable bit is the same condition as absence
        # here and is reported apart from it — an interpreter prefix would hide it by running a file
        # no operator can run.
        local why="not executable"
        if [[ ! -e "${DOCTOR_ENTRY}" ]]; then
            why="absent"
        fi
        printf '[daemon-cycle] stage=doctor SKIP: %s %s — no verdict recorded this cycle\n' \
            "${DOCTOR_ENTRY}" "${why}" >&2
        return 0
    fi
    local rc=0 verdict="pass"
    printf '[daemon-cycle] stage=doctor start entry=%s\n' "${DOCTOR_ENTRY}" >&2
    "${DOCTOR_ENTRY}" doctor >&2 || rc=$?
    if [[ "${rc}" -ne 0 ]]; then
        verdict="fail"
    fi
    printf '[daemon-cycle] stage=doctor verdict=%s rc=%d\n' "${verdict}" "${rc}" >&2
    record_doctor_verdict "${verdict}" "${rc}"
    return "${rc}"
}

# Unadjudicated-backfill head stage. The reports dir is the one daemon-apply.sh and update.sh lock,
# so all three writers serialize on one .apply-lock; the mode derives lock, marker and record from it.
BACKFILL_LOCK_LIB="${ATRIUM_APPLY_LOCK_LIB:-${SCRIPT_DIR}/../scripts/lib/apply-lock.sh}"
BACKFILL_LOCK_DIR=""

# Echo why the stage runs nothing — before any lib or lock is touched; empty → run it.
# Pending = completion record absent OR re-arm marker present; --backfill-only forces it.
get_backfill_skip_reason() {
    local reports_dir="$1"
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        printf 'dry-run\n'
    elif [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
        printf 'GA_SKIP_DB_SETUP set\n'
    elif [[ "${STAGE_MODE}" != "backfill" && -e "${reports_dir}/.unadjudicated-backfill-done" ]] \
        && [[ ! -e "${reports_dir}/.unadjudicated-backfill-pending" ]]; then
        printf 'not pending (completion record present, no re-arm marker in %s)\n' "${reports_dir}"
    fi
}

load_backfill_lock_lib() {
    if [[ ! -f "${BACKFILL_LOCK_LIB}" ]]; then
        printf '[daemon-cycle] stage=backfill FAILED: apply-lock lib missing (%s) — cycle degraded\n' \
            "${BACKFILL_LOCK_LIB}" >&2
        return 1
    fi
    # shellcheck source-path=SCRIPTDIR
    # shellcheck source=../scripts/lib/apply-lock.sh
    if ! . "${BACKFILL_LOCK_LIB}"; then
        printf '[daemon-cycle] stage=backfill FAILED: apply-lock lib failed to load (%s) — cycle degraded\n' \
            "${BACKFILL_LOCK_LIB}" >&2
        return 1
    fi
}

# A fresh data dir has no reports dir yet; without it the acquire would read as a held lock.
create_backfill_reports_dir() {
    if ! mkdir -p -- "$1"; then
        printf '[daemon-cycle] stage=backfill FAILED: reports dir not creatable (%s) — cycle degraded\n' \
            "$1" >&2
        return 1
    fi
}

# Run the mode under the acquired lock. Direct foreground child (no substitution, no pipe), so an
# INT/TERM trap fires as soon as it exits, with the mode's parent being this driver.
run_backfill_mode() {
    local reports_dir="$1" rc=0
    trap 'apply_lock_release "${BACKFILL_LOCK_DIR}"' EXIT
    trap 'apply_lock_release "${BACKFILL_LOCK_DIR}"; trap - EXIT; exit 130' INT
    trap 'apply_lock_release "${BACKFILL_LOCK_DIR}"; trap - EXIT; exit 143' TERM
    "${PYTHON_BIN}" "${PY_MODULE}" --backfill-unadjudicated --reports-dir "${reports_dir}" || rc=$?
    apply_lock_release "${BACKFILL_LOCK_DIR}"
    # an EXIT trap left armed would release, at cycle end, a lock another process is mid-acquiring
    trap - EXIT INT TERM
    return "${rc}"
}

# Mode rc → stage rc: 10 is a gate deferral (still pending, retried next cycle); any other
# non-zero (PG fault, lock not held, record write, import or argparse failure) degrades the cycle.
fold_backfill_rc() {
    local rc="$1"
    case "${rc}" in
        0) printf '[daemon-cycle] stage=backfill rc=0\n' >&2 ;;
        10) printf '[daemon-cycle] stage=backfill rc=10 DEFERRED — still pending, retried next cycle\n' >&2 ;;
        *)
            printf '[daemon-cycle] stage=backfill rc=%d FAILED — cycle degraded\n' "${rc}" >&2
            return 1
            ;;
    esac
}

run_backfill_stage() {
    local reports_dir="${AUTOAGENT_REPORTS_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/daemon-reports}"
    local skip_reason rc=0
    skip_reason="$(get_backfill_skip_reason "${reports_dir}")"
    if [[ -n "${skip_reason}" ]]; then
        printf '[daemon-cycle] stage=backfill SKIP: %s\n' "${skip_reason}" >&2
        return 0
    fi
    # shellcheck disable=SC2310  # errexit is not relied on: every failure path returns explicitly
    load_backfill_lock_lib || return 1
    # shellcheck disable=SC2310  # errexit is not relied on: every failure path returns explicitly
    create_backfill_reports_dir "${reports_dir}" || return 1
    BACKFILL_LOCK_DIR="${reports_dir}/.apply-lock"
    apply_lock_acquire "${BACKFILL_LOCK_DIR}"
    if [[ "${apply_lock_acquired}" != true ]]; then
        printf '[daemon-cycle] stage=backfill SKIP: %s held by another process — retried next cycle\n' \
            "${BACKFILL_LOCK_DIR}" >&2
        return 0
    fi
    # shellcheck disable=SC2310  # errexit is not relied on: every failure path returns explicitly
    run_backfill_mode "${reports_dir}" || rc=$?
    fold_backfill_rc "${rc}"
}

# RETIRE: hands the retired long-running daemon jobs to the launcher's residue-gated routine. It lives
# on this job because launchd runs this driver from the store on disk, so the first cycle after an
# update reaches it whichever release's updater did the swap.
# An unusable launcher is a named skip at rc 0, as in run_doctor_stage: the stage is permanent, so a
# fold would mark every cycle on that install degraded forever. A non-zero routine rc means observed
# residue is still present → degraded, never an abort. stdout → stderr: this driver's stdout carries
# no status.
run_retire_stage() {
    if [[ ! -x "${DOCTOR_ENTRY}" ]]; then
        local why="not executable"
        if [[ ! -e "${DOCTOR_ENTRY}" ]]; then
            why="absent"
        fi
        printf '[daemon-cycle] stage=retire SKIP: %s %s — retired daemon jobs not checked this cycle\n' \
            "${DOCTOR_ENTRY}" "${why}" >&2
        return 0
    fi
    local rc=0 args=("retire-launchd-jobs")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        args+=("--dry-run")
    fi
    "${DOCTOR_ENTRY}" "${args[@]}" >&2 || rc=$?
    if [[ "${rc}" -ne 0 ]]; then
        printf '[daemon-cycle] stage=retire rc=%d FAILED — retired daemon residue not cleared, cycle degraded\n' \
            "${rc}" >&2
        return "${rc}"
    fi
    printf '[daemon-cycle] stage=retire rc=0\n' >&2
}

# -- Dispatch --------------------------------------------------------------

# Aggregate exit tracking: each stage is independent (a failure logs its own rc
# and does NOT abort the next stage), but a non-zero rc from ANY dispatched
# stage is OR-accumulated into PIPELINE_RC so the final exit can report a
# degraded cycle (exit 1) instead of an unconditional clean exit 0. The PG_PUSH
# stage now contributes: a write failure (DB down) returns non-zero and is
# folded in so a DB-down cycle surfaces as degraded (DF-16). Helper: run a
# stage, fold its rc into PIPELINE_RC.
PIPELINE_RC=0
record_stage_rc() {
    local rc="$1"
    if [[ "${rc}" -ne 0 ]]; then
        PIPELINE_RC=1
    fi
}

# Apply-stage outcome, kept SEPARATE from PIPELINE_RC: that aggregate collapses
# every stage to one bit, so it cannot say WHICH stage degraded — and the apply
# stage's own rc is the only input to the composed run-record status below.
# APPLY_RAN distinguishes "apply succeeded" from "apply never dispatched" (the
# cycle/regression/aggregate modes), which must not be written as clean apply
# health.
APPLY_RAN=0
APPLY_RC=0
# Set by run_apply_stage when the apply script is absent or non-executable. SEPARATE from APPLY_RC
# because that guard returns 0 — an rc alone cannot distinguish a stage that ran cleanly from one
# that never ran, and composing `ok` for the latter is the defect this flag removes.
APPLY_UNAVAILABLE=0
record_apply_rc() {
    APPLY_RAN=1
    APPLY_RC="$1"
}

# Head stage ahead of every dispatch mode; --backfill-only exits on its rc with nothing after it.
backfill_rc=0
# shellcheck disable=SC2310  # errexit is not relied on: every failure path returns explicitly
run_backfill_stage || backfill_rc=$?
if [[ "${STAGE_MODE}" == "backfill" ]]; then
    exit "${backfill_rc}"
fi
record_stage_rc "${backfill_rc}"

# Ahead of dispatch: the one point every remaining mode passes, --backfill-only having exited above.
retire_rc=0
# shellcheck disable=SC2310  # errexit is not relied on: the rc is folded on the next line
run_retire_stage || retire_rc=$?
record_stage_rc "${retire_rc}"

set +e
case "${STAGE_MODE}" in
    full)
        run_cycle_stage
        record_stage_rc "$?"
        # Push proposals to PG BEFORE apply so the apply backlog drain finds
        # same-cycle auto-tier rows (produce-before-consume). A write failure
        # (DB down) is folded into PIPELINE_RC (DF-16).
        run_pg_push_stage
        record_stage_rc "$?"
        FULL_MODE_PG_PUSHED=1
        # Re-derive prior-cycle stale pending diffs BEFORE apply so the same
        # cycle's apply drains the freshened rows instead of re-skipping them on
        # a stale-diff mismatch (otherwise → pending fossilization).
        run_regenerate_stale_stage
        record_stage_rc "$?"
        run_apply_stage
        apply_rc=$?
        record_apply_rc "${apply_rc}"
        record_stage_rc "${apply_rc}"
        run_aggregate_stage
        record_stage_rc "$?"
        ;;
    cycle)
        run_cycle_stage
        record_stage_rc "$?"
        ;;
    apply)
        # apply-only is the manual operator drain path. Run the no-Haiku-cost
        # regenerate-stale sweep first so an operator draining a backlog of
        # stale pending rows gets them freshened-then-applied in one pass,
        # consistent with full-mode (freshen → drain). Low-risk: difflib-only,
        # UPDATEs proposed_diff only, never applies.
        run_regenerate_stale_stage
        record_stage_rc "$?"
        run_apply_stage
        apply_rc=$?
        record_apply_rc "${apply_rc}"
        record_stage_rc "${apply_rc}"
        ;;
    regression)
        run_regression_stage
        record_stage_rc "$?"
        ;;
    aggregate)
        run_aggregate_stage
        record_stage_rc "$?"
        ;;
    *)
        printf '[daemon-cycle] FATAL: unknown stage mode: %s\n' "${STAGE_MODE}" >&2
        exit 2
        ;;
esac
set -e

# PHASE2-AUTOAGENT-DUALWRITE-BEGIN
# Per-patch UPSERT into core.autoagent_proposals + core.daemon_runs +
# core.daemon_run_payload via run_pg_push_stage (defined above).
# In `full` mode the push already ran BEFORE apply (produce-before-consume), so
# this tail call is GUARDED against a second push. --cycle-only keeps the tail push.
# --regression-only reaches it too, but it runs no cycle stage, so the report carries no
# nonce of this run and the push skips (not_this_run): that mode writes no run row.
# --apply-only / --aggregate-only write no report of their own,
# so they record their run row alone (run_pg_run_row_stage) — the row the apply-health
# compose below folds into.
if [[ "${FULL_MODE_PG_PUSHED}" -eq 0 ]]; then
    # `|| pg_tail_rc=$?` keeps set -e from aborting on a non-zero push (DB down);
    # the rc is folded into PIPELINE_RC so non-full modes also surface degraded.
    pg_tail_rc=0
    case "${STAGE_MODE}" in
        apply | aggregate) run_pg_run_row_stage || pg_tail_rc=$? ;;
        *) run_pg_push_stage || pg_tail_rc=$? ;;
    esac
    record_stage_rc "${pg_tail_rc}"
fi
# PHASE2-AUTOAGENT-DUALWRITE-END

# APPLY-HEALTH-COMPOSE-BEGIN
# Sequenced AFTER the tail write on purpose: in `apply` mode FULL_MODE_PG_PUSHED
# stays 0, so the tail run-row write above runs post-apply — it is what gives the
# compose a row on a day no writing run has pushed yet, and a write placed after the
# compose could only race it. Only a dispatch that actually
# ran the apply stage writes here — the cycle/regression/aggregate modes leave
# apply health untouched rather than asserting a clean apply that never ran.
if [[ "${APPLY_RAN}" -eq 1 ]]; then
    apply_status_rc=0
    run_apply_status_stage || apply_status_rc=$?
    record_stage_rc "${apply_status_rc}"
fi
# APPLY-HEALTH-COMPOSE-END

# DOCTOR-STAGE-BEGIN
# Terminal by construction: apply rc, the composed apply health and the run row are all written
# above, so this stage observes the install and changes none of them. The rc goes through the same
# non-fatal fold every other stage uses — a red doctor degrades the cycle's aggregate (exit 1) and
# never aborts it. Runs in every dispatch mode, including dry-run: the doctor is mutation-free, and a
# mode that skipped it would be a mode whose install health nobody checks.
doctor_rc=0
run_doctor_stage || doctor_rc=$?
record_stage_rc "${doctor_rc}"
# DOCTOR-STAGE-END

# Final exit reflects the aggregate dispatch result: 0 = all dispatched stages
# clean · 1 = degraded (≥1 stage non-zero) · 2 = arg/stage-mode error · 3 =
# python3 missing · 4 = claude missing. PG_PUSH now folds its write-failure rc
# into this aggregate (DF-16 — a DB-down cycle is degraded). This lets
# launchd/monitoring distinguish a degraded run from a clean one instead of
# always seeing success.
if [[ "${PIPELINE_RC}" -ne 0 ]]; then
    printf '[daemon-cycle] cycle finished DEGRADED — at least one stage returned non-zero (exit 1)\n' >&2
    exit 1
fi
printf '[daemon-cycle] cycle finished clean (exit 0)\n' >&2
exit 0
