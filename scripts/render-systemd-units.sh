#!/usr/bin/env bash
# render-systemd-units.sh — render the glass-atrium-* systemd user units (Linux) from the rendered config.toml.
#
# The Linux counterpart of render-launchd-plists.sh: same roster, same [daemon.<job>] lifecycle keys, same
# commands, logs and environment per job. Fills scripts/systemd/glass-atrium.{service,timer}.in per job:
#   mode = "keepalive"  → glass-atrium-<job>.service (Restart=on-failure, WantedBy=default.target)
#   time = "HH:MM"      → glass-atrium-<job>.service (oneshot) + glass-atrium-<job>.timer (daily, host local time)
#
# Render-only: writes unit FILES into an output dir; never runs systemctl or touches ~/.config/systemd/user.
# Loading is lib/ga-systemd.sh (reload-launchd, daemons on|off, --load-launchd and the menu Install on Linux).
#
# Env overrides (mirror render-launchd-plists.sh):
#   GA_CONFIG_TOML   config to read           (default <GA root>/config.toml)
#   GA_SYSTEMD_OUT   rendered-unit output dir (default <GA root>/rendered/systemd)
#
# Named exit codes: 3=config missing · 4=config key missing/invalid · 6=authoring-user path leaked into a foreign render.
set -Eeuo pipefail
IFS=$'\n\t'

# bash 5.2+ patsub_replacement would expand a bare '&' in a ${var//pat/repl} replacement; keep it literal.
shopt -u patsub_replacement 2>/dev/null || true

GA_ROOT_DEFAULT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd -P)"
readonly GA_ROOT="${GA_ROOT:-${GA_ROOT_DEFAULT}}"
readonly CONFIG_TOML="${GA_CONFIG_TOML:-${GA_ROOT}/config.toml}"
OUT_DIR="${GA_SYSTEMD_OUT:-${GA_ROOT}/rendered/systemd}"
[[ "${OUT_DIR}" == /* ]] || OUT_DIR="${PWD}/${OUT_DIR}"
readonly OUT_DIR
readonly UNIT_PREFIX="glass-atrium"

SCRIPT_SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)"
readonly SCRIPT_SELF_DIR
readonly SERVICE_TEMPLATE="${SCRIPT_SELF_DIR}/systemd/glass-atrium.service.in"
readonly TIMER_TEMPLATE="${SCRIPT_SELF_DIR}/systemd/glass-atrium.timer.in"
# shellcheck source=lib/atrium-config.sh
source "${SCRIPT_SELF_DIR}/lib/atrium-config.sh"
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${SCRIPT_SELF_DIR}/lib/path-guard.sh"
# job names = lib/ga-env.sh LAUNCHD_JOBS (the active roster), as in render-launchd-plists.sh
readonly -a JOBS=(
  monitor
  monitor-log-rotate
  pg-backup
  autoagent-cycle
  wiki-compile
)

CUR_TMP=""
cleanup() {
  local exit_code=$?
  # shellcheck disable=SC2310  # pure predicate
  if ga_guard_path "${CUR_TMP}"; then rm -f -- "${CUR_TMP:?}"; fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM
trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR

log() { printf 'render-systemd-units: %s\n' "$*" >&2; }
die() {
  local code="$1"
  shift
  printf 'render-systemd-units: FATAL: %s\n' "$*" >&2
  exit "${code}"
}

[[ -f "${CONFIG_TOML}" ]] \
  || die 3 "config not found: ${CONFIG_TOML} (run 'glass-atrium render-config' first)"
[[ -f "${SERVICE_TEMPLATE}" && -f "${TIMER_TEMPLATE}" ]] \
  || die 3 "unit templates missing under ${SCRIPT_SELF_DIR}/systemd"
export ATRIUM_CONFIG_TOML="${CONFIG_TOML}"

toml() { atrium_toml_get "$1" "$2"; }

# refuse_control_chars NAME VALUE — a value written into a unit holds no control character: a
# newline ends the line it is written on, and what follows reads as a directive of its own.
refuse_control_chars() {
  [[ "$2" != *[[:cntrl:]]* ]] || die 4 "$1 holds a control character; a unit file takes none"
}

require_abs_path() {
  local val
  val="$(toml "$1" "$2")"
  [[ -n "${val}" ]] || die 4 "missing $1.$2 in ${CONFIG_TOML}"
  refuse_control_chars "$1.$2" "${val}"
  [[ "${val}" == /* ]] || die 4 "$1.$2='${val}' must be an absolute path (unrendered template?)"
  printf '%s\n' "${val}"
}

TIMEZONE_CONFIGURED="$(toml "[meta]" "timezone")"
[[ -n "${TIMEZONE_CONFIGURED}" ]] || die 4 "missing [meta].timezone in ${CONFIG_TOML}"
TIMEZONE="$(atrium_resolve_timezone "${TIMEZONE_CONFIGURED}")"
ROOT_PATH="$(require_abs_path "[paths]" "root")"
TARGET_HOME_PATH="$(require_abs_path "[paths]" "target_home")"
MONITOR_DIR="$(require_abs_path "[paths]" "monitor")"
NODE_BIN="$(require_abs_path "[paths]" "node_bin")"
LOG_ROOT="$(require_abs_path "[paths]" "log_root")"
readonly TIMEZONE ROOT_PATH TARGET_HOME_PATH MONITOR_DIR NODE_BIN LOG_ROOT

RENDER_HOME="$(dirname -- "${TARGET_HOME_PATH}")"
[[ "${RENDER_HOME}" != "/" && "${RENDER_HOME}" == /* ]] \
  || die 4 "cannot derive target HOME from [paths].target_home='${TARGET_HOME_PATH}'"
readonly RENDER_HOME

# Same PATH shape as the plists: the node dir, then the claude_bin dir when it differs, then the system dirs.
NODE_DIR="$(dirname -- "${NODE_BIN}")"
CLAUDE_BIN_CONFIGURED="$(toml "[paths]" "claude_bin")"
PATH_LEAD="${NODE_DIR}:"
if [[ "${CLAUDE_BIN_CONFIGURED}" == /* && "$(dirname -- "${CLAUDE_BIN_CONFIGURED}")" != "${NODE_DIR}" ]]; then
  PATH_LEAD="${NODE_DIR}:$(dirname -- "${CLAUDE_BIN_CONFIGURED}"):"
fi
readonly PATH_VALUE="${PATH_LEAD}/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
readonly WIKI_ROOT="${ROOT_PATH}/wiki"
# Data-root log dir, the same one render-launchd-plists.sh uses (DATA_LOG_DIR): the units set no GA_DATA_ROOT,
# so at run time the data root is the target HOME's .glass-atrium.
DATA_LOG_DIR="$(atrium_daemon_log_dir_of_home "${RENDER_HOME}")"
readonly DATA_LOG_DIR

# The variables of the system's loader, Node and OpenSSL that act on the monitor and that it has no use for; which are not
# in the list, and why: render-launchd-plists.sh → MONITOR_EMPTY_VARIABLES. systemd drops them last, whoever set them;
# NODE_OPTIONS is given empty instead, beside the monitor's other variables.
readonly -a MONITOR_UNSET_VARIABLES=(
  LD_AUDIT
  LD_LIBRARY_PATH
  LD_PRELOAD
  NODE_COMPILE_CACHE
  NODE_DEBUG
  NODE_DEBUG_NATIVE
  NODE_ICU_DATA
  NODE_NO_WARNINGS
  NODE_PATH
  NODE_PENDING_DEPRECATION
  NODE_PRESERVE_SYMLINKS
  NODE_PRESERVE_SYMLINKS_MAIN
  NODE_REDIRECT_WARNINGS
  NODE_SKIP_PLATFORM_CHECK
  NODE_TLS_REJECT_UNAUTHORIZED
  NODE_V8_COVERAGE
  OPENSSL_CONF
  OPENSSL_CONF_INCLUDE
  OPENSSL_ENGINES
  OPENSSL_MODULES
  SSLKEYLOGFILE
)

# Specifier escaping: systemd expands %X in every value below, so a literal % is written %%.
esc_spec() { printf '%s\n' "${1//%/%%}"; }

# One ExecStart= word: double-quoted, with \ and " escaped, $ written $$ (no variable expansion) and % as %%.
exec_word() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//\$/\$\$}"
  s="${s//%/%%}"
  printf '"%s"' "${s}"
}

exec_line() {
  local out="" w
  for w in "$@"; do
    refuse_control_chars "an ExecStart word" "${w}"
    out="${out:+${out} }$(exec_word "${w}")"
  done
  printf '%s\n' "${out}"
}

# One shell word inside a `bash -c` command string (bash's own %q): systemd hands the string to bash as one
# argument and bash then splits it, so a path with a space or a shell metacharacter is quoted here to stay one
# word. A plain path is unchanged.
sh_quote() { printf '%q' "$1"; }

# One Environment= line per KEY=value argument, the whole assignment double-quoted.
env_lines() {
  local kv s out=""
  for kv in "$@"; do
    refuse_control_chars "the Environment value ${kv%%=*}" "${kv}"
    s="${kv//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//%/%%}"
    out="${out}Environment=\"${s}\""$'\n'
  done
  printf '%s' "${out%$'\n'}"
}

# daily time from [daemon.<job>].time, normalised to HH:MM; empty for a keepalive job; dies on anything else.
job_time() {
  local job="$1" mode time_val hour minute
  mode="$(toml "[daemon.${job}]" "mode")"
  time_val="$(toml "[daemon.${job}]" "time")"
  [[ "${mode}" == "keepalive" ]] && return 0
  [[ "${time_val}" =~ ^([0-9]{1,2}):([0-9]{2})$ ]] \
    || die 4 "[daemon.${job}] needs mode=\"keepalive\" or time=\"HH:MM\" (mode='${mode}' time='${time_val}')"
  hour=$((10#${BASH_REMATCH[1]}))
  minute=$((10#${BASH_REMATCH[2]}))
  ((hour <= 23 && minute <= 59)) || die 4 "[daemon.${job}].time '${time_val}' out of range"
  printf '%02d:%02d\n' "${hour}" "${minute}"
}

fill() {
  local text="$1"
  shift
  while [[ $# -ge 2 ]]; do
    text="${text//@$1@/$2}"
    shift 2
  done
  printf '%s\n' "${text}"
}

write_atomic() {
  local dest="$1" body="$2"
  CUR_TMP="${dest}.ga-render.$$"
  printf '%s\n' "${body}" >"${CUR_TMP}"
  mv -f -- "${CUR_TMP}" "${dest}"
  CUR_TMP=""
  log "rendered ${dest}"
}

# Every job log but the monitor's sits in the owner-only data-root log dir, never /tmp: /tmp is shared with
# every local account, and a file or symlink planted there under the log's name would take the job's output.
# systemd opens StandardOutput=append: paths itself and creates no parent dir, so the load step makes
# DATA_LOG_DIR (0700) before any unit starts (lib/ga-launchd.sh -> ensure_launchd_log_dir).
render_job() {
  local job="$1" unit="${UNIT_PREFIX}-$1" when exec_start env workdir out_log err_log type extra
  when="$(job_time "${job}")"
  workdir="${RENDER_HOME}"
  case "${job}" in
    monitor)
      exec_start="$(exec_line "${NODE_BIN}" --disable-sigusr1 --no-inspect "${MONITOR_DIR}/dist/server/main.js")"
      env="$(env_lines "HOME=${RENDER_HOME}" "NODE_ENV=production" "NODE_OPTIONS=" "PATH=${PATH_VALUE}" "PGTZ=UTC" "TZ=UTC")"
      env+=$'\n'"UnsetEnvironment=$(IFS=' ' && printf '%s' "${MONITOR_UNSET_VARIABLES[*]}")"
      workdir="${MONITOR_DIR}"
      out_log="${LOG_ROOT}/monitor.out.log"
      err_log="${LOG_ROOT}/monitor.err.log"
      ;;
    monitor-log-rotate)
      exec_start="$(exec_line /bin/bash "${ROOT_PATH}/scripts/monitor-log-rotate.sh")"
      env="$(env_lines "HOME=${RENDER_HOME}" "PATH=${PATH_VALUE}")"
      out_log="${DATA_LOG_DIR}/monitor-log-rotate.out.log"
      err_log="${DATA_LOG_DIR}/monitor-log-rotate.err.log"
      ;;
    pg-backup)
      exec_start="$(exec_line /bin/bash -c "$(sh_quote "${ROOT_PATH}/scripts/pg-backup.sh")")"
      env="$(env_lines "HOME=${RENDER_HOME}" "PATH=${PATH_VALUE}")"
      out_log="${DATA_LOG_DIR}/pg-backup.log"
      err_log="${DATA_LOG_DIR}/pg-backup.log"
      ;;
    autoagent-cycle)
      exec_start="$(exec_line /bin/bash -l -c "bash $(sh_quote "${ROOT_PATH}/autoagent/daemon-cycle.sh")")"
      env="$(env_lines "HOME=${RENDER_HOME}" "PATH=${PATH_VALUE}" "TZ=${TIMEZONE}")"
      out_log="${DATA_LOG_DIR}/autoagent-daemon-loop.log"
      err_log="${DATA_LOG_DIR}/autoagent-daemon-loop.log"
      ;;
    wiki-compile)
      # the daemon-cycle append is opened by the shell, not systemd, so the command makes the dir itself
      exec_start="$(exec_line /bin/bash -lc "$(sh_quote "${ROOT_PATH}/scripts/wiki-daily-compile.sh"); (umask 077 && mkdir -p '${DATA_LOG_DIR}'); $(sh_quote "${ROOT_PATH}/scripts/wiki-daemon-cycle.sh") >> '${DATA_LOG_DIR}/wiki-daemon-loop.log' 2>&1")"
      env="$(env_lines "HOME=${RENDER_HOME}" "PATH=${PATH_VALUE}" "WIKI_ROOT=${WIKI_ROOT}")"
      out_log="${DATA_LOG_DIR}/wiki-compile.log"
      err_log="${DATA_LOG_DIR}/wiki-compile.log"
      ;;
    *) die 4 "unknown job: ${job}" ;;
  esac

  if [[ -z "${when}" ]]; then
    type=simple
    extra=$'Restart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target'
  else
    type=oneshot
    extra="TimeoutStartSec=infinity"
  fi

  write_atomic "${OUT_DIR}/${unit}.service" "$(fill "$(<"${SERVICE_TEMPLATE}")" \
    JOB "${job}" ROOT "$(esc_spec "${ROOT_PATH}")" TYPE "${type}" EXEC_START "${exec_start}" \
    WORKDIR "$(esc_spec "${workdir}")" ENVIRONMENT "${env}" OUT_LOG "$(esc_spec "${out_log}")" \
    ERR_LOG "$(esc_spec "${err_log}")" SERVICE_EXTRA "${extra}")"

  # a job that became keepalive must not keep a stale timer from an earlier render
  local timer="${OUT_DIR}/${unit}.timer"
  if [[ -z "${when}" ]]; then
    if [[ -e "${timer}" ]]; then
      # shellcheck disable=SC2310  # a refused path leaves the timer in place
      if ga_guard_path "${timer}"; then rm -f -- "${timer:?}"; fi
    fi
    return 0
  fi
  write_atomic "${timer}" "$(fill "$(<"${TIMER_TEMPLATE}")" JOB "${job}" TIME "${when}" UNIT "${unit}")"
}

main() {
  mkdir -p -- "${OUT_DIR}"
  local job
  for job in "${JOBS[@]}"; do render_job "${job}"; done

  # a FOREIGN-user render (target home != running $HOME) must carry zero authoring-user paths
  if [[ "${RENDER_HOME}" != "${HOME}" ]]; then
    local leaks
    leaks="$(grep -lF "${HOME}" "${OUT_DIR}/${UNIT_PREFIX}"-*.service "${OUT_DIR}/${UNIT_PREFIX}"-*.timer 2>/dev/null || true)"
    [[ -z "${leaks}" ]] || die 6 "authoring-user path leaked into foreign render: ${leaks}"
    log "foreign-user render verified: 0 authoring-user path hits (target home=${RENDER_HOME})"
  fi
  log "done — ${#JOBS[@]} jobs in ${OUT_DIR}"
}

main
