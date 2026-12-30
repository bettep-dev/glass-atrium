#!/usr/bin/env bash
# Wiki cycle entry.
#
# Run by the wiki-compile launchd job after wiki-daily-compile.sh. Runs three stages
# in sequence (each independent — failure of one logs but does not abort
# the next):
#
#   1. cycle      — backlog count of raw sources with no note, then the
#                   master-index sync (implemented in wiki_daemon_cycle.py).
#                   Writes true_backlog + force_index_result to today's JSON.
#                   Calls no model.
#   2. dedup      — heuristic + Haiku duplicate cluster detection across
#                   wiki/notes/. ALL proposals dry-run; no auto-merges.
#                   (wiki-dedup.sh) — appends dedup_proposals[].
#   3. deadlinks  — broken [[wikilink]] + relative md link scan; single
#                   fuzzy match (≥0.85) auto-fixed in-place; ambiguous
#                   cases reported only. (wiki-deadlinks.sh) — appends
#                   deadlink_results[].
#
# All three stages share the same daily JSON
# (daemon-reports/wiki-<date>.json) so downstream consumers see one
# unified report.
#
# Usage:
#     wiki-daemon-cycle.sh                    # full cycle (default): cycle → dedup → deadlinks
#     wiki-daemon-cycle.sh --full-cycle       # explicit alias for default
#     wiki-daemon-cycle.sh --cycle-only       # cycle only
#     wiki-daemon-cycle.sh --dedup-only       # dedup only (against today's existing JSON)
#     wiki-daemon-cycle.sh --deadlinks-only   # deadlinks only
#     wiki-daemon-cycle.sh --dry-run          # propagate dry-run to all stages
#     wiki-daemon-cycle.sh --limit N          # accepted, no effect: the cycle stage calls no model
#     wiki-daemon-cycle.sh --skip-haiku       # accepted, no effect: the cycle stage calls no model
#     wiki-daemon-cycle.sh --skip-sync        # cycle generates report but no wiki-sync
#     wiki-daemon-cycle.sh --out PATH         # atomic write to PATH
#                                             # (default: daemon-reports/wiki-<date>.json)
#     wiki-daemon-cycle.sh --force-master-index
#                                             # Accepted but redundant: the cycle
#                                             # always invokes `wiki-sync.sh
#                                             # --force-index` via wiki_daemon_cycle.py.
#                                             # Kept so a caller still passing it
#                                             # does not hit the unknown-arg FATAL.
#
# Exits 0 whatever the backlog count is.
# Non-zero exits indicate a tooling failure (python3 missing, bad args, etc.).
# Individual stage failures do NOT propagate — each is logged, the pipeline
# continues, and the day's run row reads partial. Final exit is always 0
# unless argparse/setup fails or a signal ends the run: 130 on INT, 143 on
# TERM, once the running stage has returned — no later stage and no run row.

set -Eeuo pipefail
IFS=$'\n\t'

# This wrapper only orchestrates sub-stages (wiki_daemon_cycle.py, wiki-dedup.sh,
# wiki-deadlinks.sh) and writes no JSON itself — OUT_PATH is the shared aggregation
# path they consume. The dual-write block below reads the completed JSON and pushes
# the aggregate to PG core.daemon_runs(wiki); the wiki-*.json write lives in the
# sub-stages (wiki_daemon_cycle.py emit_report + wiki-dedup.sh / wiki-deadlinks.sh).
# Resolve script + module paths

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY_MODULE="${SCRIPT_DIR}/wiki_daemon_cycle.py"
DEDUP_SH="${SCRIPT_DIR}/wiki-dedup.sh"
DEADLINKS_SH="${SCRIPT_DIR}/wiki-deadlinks.sh"
LOCK_SCRIPT="${SCRIPT_DIR}/wiki-lock.sh"

# WIKI_ROOT: single source of truth for the wiki data root. Default = the
# glass-atrium store. The python module's DEFAULT_WIKI_ROOT also reads this env
# (the authoritative seam); threading --wiki-root explicitly below is the
# belt-and-suspenders forward. Exported so sub-stage wrappers inherit it.
WIKI_ROOT="${WIKI_ROOT:-${HOME}/.glass-atrium/wiki}"
export WIKI_ROOT

if [[ ! -f "${PY_MODULE}" ]]; then
    printf '[wiki-daemon-cycle] FATAL: missing %s\n' "${PY_MODULE}" >&2
    exit 2
fi

# Headless claude auth (launchd keychain-bypass): the duplicate check's `claude -p` calls log in
# with the token wiki-daily-compile.sh, the job's first step, also loads; without it they fall back
# to the stored desktop login, which a scheduled session cannot refresh. Read the 0600 secrets file
# with the lib's non-exporting loader: the token is held in CLAUDE_AUTH_TOKEN_HELD (never exported)
# and reaches the one stage that calls the model through claude_auth_run alone — the lock helper,
# the cycle stage and its index sync, the dead-link stage and the PG push run without it.
# No secrets file → loud WARN + keychain fallback. The lib ships beside this script, so a copy
# without it is a broken install and stops here.
CLAUDE_AUTH_ENV_LIB="${SCRIPT_DIR}/lib/claude-auth-env.sh"
if [[ ! -r "${CLAUDE_AUTH_ENV_LIB}" ]]; then
    printf '[wiki-daemon-cycle] FATAL: cannot source the login helper %s\n' "${CLAUDE_AUTH_ENV_LIB}" >&2
    exit 2
fi
# shellcheck source-path=SCRIPTDIR source=lib/claude-auth-env.sh
. "${CLAUDE_AUTH_ENV_LIB}"
claude_auth_load_token

# Parse CLI args

DRY_RUN=0
OUT_PATH=""
EXTRA_ARGS=()
STAGE_MODE="full"  # full | cycle | dedup | deadlinks

while [[ $# -gt 0 ]]; do
    case "$1" in
        --limit)
            shift
            # its value is dropped unread; a switch after a bare --limit is not its value
            if [[ $# -gt 0 && "$1" != --* ]]; then
                shift
            fi
            ;;
        --limit=* | --skip-haiku | --force-master-index)
            # accepted, no effect (see Usage above)
            shift
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --skip-sync)
            EXTRA_ARGS+=("--skip-sync")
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
        --full-cycle)
            STAGE_MODE="full"
            shift
            ;;
        --cycle-only)
            STAGE_MODE="cycle"
            shift
            ;;
        --dedup-only)
            STAGE_MODE="dedup"
            shift
            ;;
        --deadlinks-only)
            STAGE_MODE="deadlinks"
            shift
            ;;
        -h|--help)
            sed -n '2,40p' "${BASH_SOURCE[0]}"
            exit 0
            ;;
        *)
            printf '[wiki-daemon-cycle] FATAL: unknown arg: %s\n' "$1" >&2
            exit 2
            ;;
    esac
done

# Locate python3

# No override → the shared resolver's answer (lib/ga-python.sh): the install's pinned environment
# when it has one, else python3. The cycle's PG push starts the psycopg writer under the interpreter
# it runs in. The resolver ships beside this script; readability checked first so its absence is a
# named line, not a bare failed source.
if [[ ! -r "${SCRIPT_DIR}/lib/ga-python.sh" ]]; then
    printf '[wiki-daemon-cycle] FATAL: cannot source the interpreter resolver %s\n' "${SCRIPT_DIR}/lib/ga-python.sh" >&2
    exit 2
fi
# shellcheck source-path=SCRIPTDIR source=lib/ga-python.sh
. "${SCRIPT_DIR}/lib/ga-python.sh"
PYTHON_BIN="${WIKI_DAEMON_PYTHON_BIN:-$(ga_python_bin)}"
if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
    printf '[wiki-daemon-cycle] FATAL: %s not found on PATH\n' "${PYTHON_BIN}" >&2
    exit 3
fi

# Resolve output destination

CYCLE_DATE="$(date -u +%Y-%m-%d)"
CYCLE_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REPORTS_DIR="${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/daemon-reports"
DEFAULT_REPORT_PATH="${REPORTS_DIR}/wiki-${CYCLE_DATE}.json"

if [[ "${DRY_RUN}" -eq 1 ]]; then
    OUT_PATH="${OUT_PATH:-/tmp/wiki-daemon-cycle-${CYCLE_DATE}.dryrun.json}"
    # Dry-run skips the index sync (side-effect free); the cycle stage calls no model.
    EXTRA_ARGS+=("--skip-sync")
else
    OUT_PATH="${OUT_PATH:-${DEFAULT_REPORT_PATH}}"
fi

# Ensure reports directory exists for non-dry-run paths.
mkdir -p "$(dirname "${OUT_PATH}")"

# No token is its own state, named before a model call is made: the duplicate check then has the
# stored login only, and stops its calls at the first one that cannot log in.
if [[ -z "${CLAUDE_AUTH_TOKEN_HELD}" && "${DRY_RUN}" -eq 0 ]] \
    && [[ "${STAGE_MODE}" == "full" || "${STAGE_MODE}" == "dedup" ]]; then
    printf '[wiki-daemon-cycle] login: no headless token is held — the duplicate check calls the model on the stored login only\n' >&2
fi

# Stage runners
#
# Each stage runs with `set +e` locally so a non-zero exit doesn't abort the
# pipeline — we capture and report it instead. Stages share OUT_PATH so the
# JSON accumulates the cycle fields + dedup_proposals + deadlink_results in a
# single file per cycle.

# stages that were asked for and failed or could not start, space-separated → the PG push
FAILED_STAGES=""

run_cycle_stage() {
    local rc=0
    local args=("--wiki-root" "${WIKI_ROOT}" "--out" "${OUT_PATH}")
    if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
        args+=("${EXTRA_ARGS[@]}")
    fi
    "${PYTHON_BIN}" "${PY_MODULE}" "${args[@]}" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[wiki-daemon-cycle] stage=cycle rc=0 report=%s\n' "${OUT_PATH}" >&2
    else
        printf '[wiki-daemon-cycle] stage=cycle rc=%d FAILED (continuing)\n' "${rc}" >&2
        FAILED_STAGES+=" cycle"
    fi
    return "${rc}"
}

run_dedup_stage() {
    if [[ ! -x "${DEDUP_SH}" ]]; then
        printf '[wiki-daemon-cycle] stage=dedup SKIP: %s not executable\n' "${DEDUP_SH}" >&2
        FAILED_STAGES+=" dedup"
        return 0
    fi
    local rc=0
    # dedup writes to the same OUT_PATH (its --out maps to --out-json inside the
    # Python module, which appends dedup_proposals[]).
    local args=("--out" "${OUT_PATH}")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        args+=("--dry-run")
    fi
    # the one stage that calls the model: it alone is started with the held token
    claude_auth_run "${DEDUP_SH}" "${args[@]}" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[wiki-daemon-cycle] stage=dedup rc=0\n' >&2
    else
        printf '[wiki-daemon-cycle] stage=dedup rc=%d (continuing)\n' "${rc}" >&2
        FAILED_STAGES+=" dedup"
    fi
    return "${rc}"
}

run_deadlinks_stage() {
    if [[ ! -x "${DEADLINKS_SH}" ]]; then
        printf '[wiki-daemon-cycle] stage=deadlinks SKIP: %s not executable\n' \
            "${DEADLINKS_SH}" >&2
        FAILED_STAGES+=" deadlinks"
        return 0
    fi
    local rc=0
    # deadlink results also merge into OUT_PATH (deadlink_results[] key).
    local args=("--out" "${OUT_PATH}")
    if [[ "${DRY_RUN}" -eq 1 ]]; then
        # the deadlinks dry-run flag is named --dry-run-all (no auto-fix writes).
        args+=("--dry-run-all")
    fi
    "${DEADLINKS_SH}" "${args[@]}" || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
        printf '[wiki-daemon-cycle] stage=deadlinks rc=0\n' >&2
    else
        printf '[wiki-daemon-cycle] stage=deadlinks rc=%d (continuing)\n' "${rc}" >&2
        FAILED_STAGES+=" deadlinks"
    fi
    return "${rc}"
}

# Concurrency guard (wiki-compile lock)
#
# Share the SAME lock name as the 04:50 cron (wiki-daily-compile.sh) so this
# cycle and the cron mutually exclude: both contend for the date-keyed OUT_PATH
# JSON and the core.daemon_runs(wiki) UPSERT. (The wiki-sync stage's own
# wiki-sync lock only serializes index regeneration, a strict subset.) Held by
# the cron → skip this cycle (exit 0); the cron's run is authoritative for the
# day. Short 5s timeout mirrors the cron — a held lock means real concurrent
# work, not a slow acquire worth queueing behind.

if [[ -x "${LOCK_SCRIPT}" ]]; then
    # Armed before the acquire: release frees only a lock this shell holds, so a signal during the
    # acquire leaves none behind and a contended run leaves the other holder's alone.
    trap '"${LOCK_SCRIPT}" release wiki-compile 2>/dev/null || true' EXIT
    # A signal ends the run through that EXIT trap: a handler that only returned would start the next
    # stage with the lock given back.
    trap 'exit 130' INT
    trap 'exit 143' TERM
    if ! "${LOCK_SCRIPT}" acquire wiki-compile 5; then
        printf '[wiki-daemon-cycle] another run holds wiki-compile lock — skipping cycle pid=%s\n' \
            "$$" >&2
        exit 0
    fi
    # wiki-compile is non-reentrant: the dedup + deadlinks sub-stages each `with
    # wiki-compile` self-lock, so re-acquiring this ancestor-held lock would block
    # to timeout and skip the stage silently. This flag tells children the ancestor
    # already serializes them → run the inner command directly. Exported ONLY on a
    # real successful acquire so a standalone child invocation still self-locks.
    export WIKI_COMPILE_LOCK_HELD=1
fi

# Dispatch

set +e
case "${STAGE_MODE}" in
    full)
        run_cycle_stage
        run_dedup_stage
        run_deadlinks_stage
        ;;
    cycle)
        run_cycle_stage
        ;;
    dedup)
        run_dedup_stage
        ;;
    deadlinks)
        run_deadlinks_stage
        ;;
    *)
        printf '[wiki-daemon-cycle] FATAL: unknown stage mode: %s\n' "${STAGE_MODE}" >&2
        exit 2
        ;;
esac
set -e

# After all stages write OUT_PATH (the daily JSON), mirror an aggregate row into
# core.daemon_runs(daemon_name='wiki') + the full JSON into core.daemon_run_payload.
# Skip on dry-run, or when no stage failed and the report file is still absent.
# Helper swallows failures (fail-loud-and-skip); pg_rc captured separately so the
# start/end/rc trace surfaces in the loop log while || true is preserved.
PG_PUSH_PY="${SCRIPT_DIR}/_pg_push_wiki_cycle.py"
FAILED_STAGES="${FAILED_STAGES# }"
if [[ "${DRY_RUN}" -eq 0 && -f "${PG_PUSH_PY}" ]] \
    && [[ -f "${OUT_PATH}" || -n "${FAILED_STAGES}" ]]; then
    printf '[wiki-daemon-cycle] PG_PUSH start out=%s date=%s started=%s failed_stages=%s\n' \
        "${OUT_PATH}" "${CYCLE_DATE}" "${CYCLE_STARTED_AT}" "${FAILED_STAGES:-none}" >&2
    pg_rc=0
    OUT_PATH="${OUT_PATH}" \
        CYCLE_DATE="${CYCLE_DATE}" \
        CYCLE_STARTED_AT="${CYCLE_STARTED_AT}" \
        FAILED_STAGES="${FAILED_STAGES}" \
        STAGE_MODE="${STAGE_MODE}" \
        "${PYTHON_BIN}" "${PG_PUSH_PY}" || pg_rc=$?
    printf '[wiki-daemon-cycle] PG_PUSH end rc=%d\n' "${pg_rc}" >&2
else
    # 5-field skip reason (parity with autoagent daemon-cycle.sh).
    out_size_label="missing"
    if [[ -e "${OUT_PATH}" ]]; then
        if [[ -s "${OUT_PATH}" ]]; then
            out_size_label="nonzero"
        else
            out_size_label="empty"
        fi
    fi
    helper_label="missing"
    if [[ -f "${PG_PUSH_PY}" ]]; then
        helper_label="present"
    fi
    printf '[wiki-daemon-cycle] PG_PUSH SKIP dry=%d out_size=%s helper=%s out=%s\n' \
        "${DRY_RUN}" "${out_size_label}" "${helper_label}" "${OUT_PATH}" >&2
fi

exit 0
