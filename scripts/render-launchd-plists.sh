#!/usr/bin/env bash
# render-launchd-plists.sh — render the active com.glass-atrium.* launchd plists
# from the rendered config.toml (single upper SoT — see config.toml.example).
#
# RENDER-ONLY contract (T32): writes plist FILES into an output dir; NEVER touches
# launchctl or ~/Library/LaunchAgents. Loading stays a manual user action
# (scripts/daemon-README.md "Loading the launchd Plists"); the engine's only
# launchctl mutation stays behind --repoint-launchd.
#
# Every absolute path derives from config values — the target user's HOME is the
# parent of [paths].target_home, NOT the running $HOME — so a config prepared for
# ANOTHER user yields only target-user paths; a foreign render that leaks the
# running user's HOME loud-fails (exit 6).
#
# Env overrides (mirror the engine's GA_* sandbox pattern):
#   GA_CONFIG_TOML  config to read            (default <GA root>/config.toml)
#   GA_PLIST_OUT    rendered-plist output dir (default <GA root>/rendered/launchd)
#
# Named exit codes: 3=config missing · 4=config key missing/invalid ·
# 5=plutil lint failure · 6=authoring-user path leaked into a foreign render.
set -Eeuo pipefail
IFS=$'\n\t'

# bash 5.2+ turns patsub_replacement ON by default, making a bare '&' in a
# ${var//pat/repl} REPLACEMENT expand to the matched text — corrupting xml_escape's
# entities (${s//</&lt;} → '<lt;', dropping '&'). Disable it so '&' stays literal
# on every bash; guarded so bash 3.2 (no such option) is a harmless no-op (NOT '\&'
# escaping, which bash 3.2 would emit literally).
shopt -u patsub_replacement 2>/dev/null || true

# GA root = parent of this script's scripts/ dir (portable, same idiom as the engine)
GA_ROOT_DEFAULT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd -P)"
readonly GA_ROOT="${GA_ROOT:-${GA_ROOT_DEFAULT}}"
readonly CONFIG_TOML="${GA_CONFIG_TOML:-${GA_ROOT}/config.toml}"
OUT_DIR="${GA_PLIST_OUT:-${GA_ROOT}/rendered/launchd}"
# Anchored to the invoking cwd once → every temp plist is absolute, so the exit guard lets it delete.
[[ "${OUT_DIR}" == /* ]] || OUT_DIR="${PWD}/${OUT_DIR}"
readonly OUT_DIR
readonly LABEL_PREFIX="com.glass-atrium"

# Shared timezone resolver (atrium_resolve_timezone) — resolves the 'auto' sentinel
# to a concrete host IANA zone so the rendered plist NEVER embeds 'auto' (launchd +
# monitor consume the literal). Sourced relative to this script (symlink-farm copy
# finds its lib); side-effect-free under strict mode (only defines functions).
SCRIPT_SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd -P)"
readonly SCRIPT_SELF_DIR
# shellcheck source=lib/atrium-config.sh
source "${SCRIPT_SELF_DIR}/lib/atrium-config.sh"
# shellcheck source-path=SCRIPTDIR source=lib/path-guard.sh
source "${SCRIPT_SELF_DIR}/lib/path-guard.sh"
# job names = lib/ga-env.sh LAUNCHD_JOBS (the active roster), each with a [daemon.<name>] stanza in config.toml
readonly -a JOBS=(
  monitor
  monitor-log-rotate
  pg-backup
  autoagent-cycle
  wiki-compile
)

# temp + cleanup
CUR_TMP=""
cleanup() {
  local exit_code=$?
  # Empty between jobs → the guard skips it silently.
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${CUR_TMP}"; then rm -f -- "${CUR_TMP:?}"; fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM
trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR

# logging
log() { printf 'render-launchd-plists: %s\n' "$*" >&2; }
die() {
  local code="$1"
  shift
  printf 'render-launchd-plists: FATAL: %s\n' "$*" >&2
  exit "${code}"
}

[[ -f "${CONFIG_TOML}" ]] \
  || die 3 "config not found: ${CONFIG_TOML} (run 'glass-atrium render-config' first)"

# TOML value extraction (table-scoped, same idiom as render-monitor-env.sh)
# awk tracks the active table header so a same-named key in another section is
# never matched. Args: $1 = table header literal · $2 = key name.
extract_toml_value() {
  local section="$1" key="$2"
  awk -v want="${section}" -v key="${key}" '
    /^[[:space:]]*\[/ { cur = $0; gsub(/[[:space:]]/, "", cur) }
    cur == want && $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
      val = $0
      sub(/^[^=]*=[[:space:]]*/, "", val)
      sub(/[[:space:]]*(#.*)?$/, "", val)
      gsub(/^"|"$/, "", val)
      print val
      exit
    }
  ' "${CONFIG_TOML}"
}

require_toml_value() {
  local section="$1" key="$2" val
  val="$(extract_toml_value "${section}" "${key}")"
  [[ -n "${val}" ]] || die 4 "missing ${section}.${key} in ${CONFIG_TOML}"
  printf '%s\n' "${val}"
}

# absolute-path variant — an unexpanded ${HOME} template literal fails here
require_abs_path() {
  local val
  val="$(require_toml_value "$1" "$2")"
  [[ "${val}" == /* ]] \
    || die 4 "$1.$2='${val}' must be an absolute path (unrendered template?)"
  printf '%s\n' "${val}"
}

# config load
# [meta].timezone may be 'auto' (host-default) — resolve to a CONCRETE IANA name
# so the plist never embeds 'auto'; require_toml_value still loud-fails (exit 4) on
# an absent key. Resolution is build-time host detection (TZ-immune symlink read).
TIMEZONE_CONFIGURED="$(require_toml_value "[meta]" "timezone")"
TIMEZONE="$(atrium_resolve_timezone "${TIMEZONE_CONFIGURED}")"
ROOT_PATH="$(require_abs_path "[paths]" "root")"
TARGET_HOME_PATH="$(require_abs_path "[paths]" "target_home")"
MONITOR_DIR="$(require_abs_path "[paths]" "monitor")"
NODE_BIN="$(require_abs_path "[paths]" "node_bin")"
LOG_ROOT="$(require_abs_path "[paths]" "log_root")"
readonly TIMEZONE ROOT_PATH TARGET_HOME_PATH MONITOR_DIR NODE_BIN LOG_ROOT

# target user's HOME = parent of the harness home anchor ([paths].target_home,
# canonically <home>/.claude) — config-derived so ONE input drives the render
RENDER_HOME="$(dirname -- "${TARGET_HOME_PATH}")"
[[ "${RENDER_HOME}" != "/" && "${RENDER_HOME}" == /* ]] \
  || die 4 "cannot derive target HOME from [paths].target_home='${TARGET_HOME_PATH}'"
readonly RENDER_HOME

# launchd jobs get a minimal fixed PATH; the node dir leads (config-derived, no
# hardcoded Homebrew assumption). The Homebrew bin dir is derived from
# [paths].claude_bin's dirname and inserted after the node dir — the launchd jobs
# shell out to tmux/claude/bun/lsof (daily-restart + daemon supervisors) which live
# there; omitting it silently killed every daily restart when node_bin sits outside
# Homebrew. Fall back to the canonical /opt/homebrew/bin when claude_bin is absent —
# inert on Intel (and any host without that dir), since a non-existent PATH entry is
# simply ignored.
NODE_DIR="$(dirname -- "${NODE_BIN}")"
CLAUDE_BIN_CONFIGURED="$(extract_toml_value "[paths]" "claude_bin")"
if [[ "${CLAUDE_BIN_CONFIGURED}" == /* ]]; then
  BREW_DIR="$(dirname -- "${CLAUDE_BIN_CONFIGURED}")"
else
  BREW_DIR="/opt/homebrew/bin"
fi
# Skip the BREW_DIR segment when it already equals NODE_DIR — otherwise the PATH
# carries a duplicate '/opt/homebrew/bin:/opt/homebrew/bin:' (node + claude in the
# same Homebrew bin). Ordering and fallback are unchanged; only the redundant repeat
# is dropped.
PATH_LEAD="${NODE_DIR}:"
[[ "${BREW_DIR}" != "${NODE_DIR}" ]] && PATH_LEAD="${NODE_DIR}:${BREW_DIR}:"
readonly PATH_VALUE="${PATH_LEAD}/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
readonly WIKI_ROOT="${ROOT_PATH}/wiki"
# Data-root log dir (ga_paths.get_log_root twin): the launchd env sets no GA_DATA_ROOT,
# so at run time the data root is the target HOME's .glass-atrium.
DATA_LOG_DIR="$(atrium_daemon_log_dir_of_home "${RENDER_HOME}")"
readonly DATA_LOG_DIR

# The variables of the system's loader, Node and OpenSSL that act on the monitor and that it has no use for. launchd
# cannot leave out one that its own environment holds, so the monitor is given each of them empty. Not in the list:
# - a network's own trust files and proxy, the host's to set: NODE_EXTRA_CA_CERTS, NODE_USE_ENV_PROXY,
#   NODE_USE_SYSTEM_CA, SSL_CERT_DIR, SSL_CERT_FILE
# - two that act when empty: UV_THREADPOOL_SIZE (Node keeps one thread), NODE_TEST_CONTEXT (the monitor takes itself
#   for a test and refuses its database)
readonly -a MONITOR_EMPTY_VARIABLES=(
  DYLD_FALLBACK_FRAMEWORK_PATH
  DYLD_FALLBACK_LIBRARY_PATH
  DYLD_FRAMEWORK_PATH
  DYLD_IMAGE_SUFFIX
  DYLD_INSERT_LIBRARIES
  DYLD_LIBRARY_PATH
  DYLD_VERSIONED_FRAMEWORK_PATH
  DYLD_VERSIONED_LIBRARY_PATH
  NODE_COMPILE_CACHE
  NODE_DEBUG
  NODE_DEBUG_NATIVE
  NODE_ICU_DATA
  NODE_NO_WARNINGS
  NODE_OPTIONS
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

# XML escaping
xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s\n' "${s}"
}

# Shell-quote one word for a `bash -c` command string (bash's own %q), so a path
# with spaces or shell metacharacters stays one word. A plain path is unchanged.
sh_quote() { printf '%q' "$1"; }

E_HOME="$(xml_escape "${RENDER_HOME}")"
E_PATH="$(xml_escape "${PATH_VALUE}")"
E_ROOT="$(xml_escape "${ROOT_PATH}")"
E_MONITOR="$(xml_escape "${MONITOR_DIR}")"
E_NODE="$(xml_escape "${NODE_BIN}")"
E_LOGROOT="$(xml_escape "${LOG_ROOT}")"
E_TZ="$(xml_escape "${TIMEZONE}")"
E_WIKI="$(xml_escape "${WIKI_ROOT}")"
E_DATA_LOG="$(xml_escape "${DATA_LOG_DIR}")"
readonly E_HOME E_PATH E_ROOT E_MONITOR E_NODE E_LOGROOT E_TZ E_WIKI E_DATA_LOG

# XML fragment helpers
# one <string> element per argument (ProgramArguments entries)
arg_xml() { printf '\t\t<string>%s</string>\n' "$@"; }
# one <key>/<string> pair (EnvironmentVariables entries)
env_kv() { printf '\t\t<key>%s</key>\n\t\t<string>%s</string>\n' "$1" "$2"; }

# lifecycle keys from the job's [daemon.<name>] stanza — mode="keepalive" →
# resident job · time="HH:MM" → daily StartCalendarInterval; anything else dies
lifecycle_xml() {
  local job="$1" mode time_val hour minute
  mode="$(extract_toml_value "[daemon.${job}]" "mode")"
  time_val="$(extract_toml_value "[daemon.${job}]" "time")"
  if [[ "${mode}" == "keepalive" ]]; then
    cat <<'XML'
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>30</integer>
XML
    return 0
  fi
  [[ "${time_val}" =~ ^([0-9]{1,2}):([0-9]{2})$ ]] \
    || die 4 "[daemon.${job}] needs mode=\"keepalive\" or time=\"HH:MM\" (mode='${mode}' time='${time_val}')"
  # 10# base prefix — "04"/"08" would otherwise parse as invalid octal
  hour=$((10#${BASH_REMATCH[1]}))
  minute=$((10#${BASH_REMATCH[2]}))
  ((hour <= 23 && minute <= 59)) \
    || die 4 "[daemon.${job}].time '${time_val}' out of range"
  cat <<XML
	<key>RunAtLoad</key>
	<false/>
	<key>KeepAlive</key>
	<false/>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>${hour}</integer>
		<key>Minute</key>
		<integer>${minute}</integer>
	</dict>
XML
}

# per-job render
# Shapes mirror the proven live plists 1:1. Every StandardOutPath/StandardErrorPath sits in the
# owner-only data-root log dir, never /tmp: /tmp is shared with every local account, and a file or
# symlink planted there under the log's name would take the daemon's output. launchd opens these
# paths itself and creates no parent dir, so the install step makes DATA_LOG_DIR (0700) before any
# job loads (lib/ga-launchd.sh -> ensure_launchd_log_dir).
render_job() {
  local job="$1"
  local label="${LABEL_PREFIX}.${job}"
  local args_xml env_xml workdir out_log err_log lifecycle cmd name
  lifecycle="$(lifecycle_xml "${job}")"

  case "${job}" in
    monitor)
      # Node's debugger opens at SIGUSR1 or by launchd's own NODE_OPTIONS, both open to any process of the account → both shut
      args_xml="$(arg_xml "${E_NODE}" --disable-sigusr1 --no-inspect "${E_MONITOR}/dist/server/main.js")"
      # TZ/PGTZ=UTC pin the server clock; [meta].timezone applies to schedules
      env_xml="$(
        env_kv HOME "${E_HOME}"
        env_kv NODE_ENV production
        env_kv PATH "${E_PATH}"
        env_kv PGTZ UTC
        env_kv TZ UTC
        for name in "${MONITOR_EMPTY_VARIABLES[@]}"; do env_kv "${name}" ""; done
      )"
      workdir="${E_MONITOR}"
      out_log="${E_LOGROOT}/monitor.out.log"
      err_log="${E_LOGROOT}/monitor.err.log"
      ;;
    monitor-log-rotate)
      args_xml="$(arg_xml /bin/bash "${E_ROOT}/scripts/monitor-log-rotate.sh")"
      env_xml="$(
        env_kv HOME "${E_HOME}"
        env_kv PATH "${E_PATH}"
      )"
      workdir="${E_HOME}"
      out_log="${E_DATA_LOG}/monitor-log-rotate.out.log"
      err_log="${E_DATA_LOG}/monitor-log-rotate.err.log"
      ;;
    pg-backup)
      cmd="$(xml_escape "$(sh_quote "${ROOT_PATH}/scripts/pg-backup.sh")")"
      args_xml="$(arg_xml /bin/bash -c "${cmd}")"
      env_xml="$(
        env_kv HOME "${E_HOME}"
        env_kv PATH "${E_PATH}"
      )"
      workdir="${E_HOME}"
      out_log="${E_DATA_LOG}/pg-backup.log"
      err_log="${E_DATA_LOG}/pg-backup.log"
      ;;
    autoagent-cycle)
      # daemon-cycle.sh is consumed in place from the store (GA root) — the
      # ~/.claude/autoagent farm is gone, same store-path form as wiki-compile.
      cmd="$(xml_escape "bash $(sh_quote "${ROOT_PATH}/autoagent/daemon-cycle.sh")")"
      args_xml="$(arg_xml /bin/bash -l -c "${cmd}")"
      env_xml="$(
        env_kv HOME "${E_HOME}"
        env_kv PATH "${E_PATH}"
        env_kv TZ "${E_TZ}"
      )"
      workdir="${E_HOME}"
      out_log="${E_DATA_LOG}/autoagent-daemon-loop.log"
      err_log="${E_DATA_LOG}/autoagent-daemon-loop.log"
      ;;
    wiki-compile)
      # The daemon-cycle append goes to the owner-only data-root log dir, never /tmp
      # (shared with every local account, and a planted symlink would redirect it).
      cmd="$(xml_escape "$(sh_quote "${ROOT_PATH}/scripts/wiki-daily-compile.sh"); (umask 077 && mkdir -p '${DATA_LOG_DIR}'); $(sh_quote "${ROOT_PATH}/scripts/wiki-daemon-cycle.sh") >> '${DATA_LOG_DIR}/wiki-daemon-loop.log' 2>&1")"
      args_xml="$(arg_xml /bin/bash -lc "${cmd}")"
      env_xml="$(
        env_kv HOME "${E_HOME}"
        env_kv PATH "${E_PATH}"
        env_kv WIKI_ROOT "${E_WIKI}"
      )"
      workdir="${E_HOME}"
      out_log="${E_DATA_LOG}/wiki-compile.log"
      err_log="${E_DATA_LOG}/wiki-compile.log"
      ;;
    *) die 4 "unknown job: ${job}" ;;
  esac

  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
${args_xml}
	</array>
${lifecycle}
	<key>WorkingDirectory</key>
	<string>${workdir}</string>
	<key>StandardOutPath</key>
	<string>${out_log}</string>
	<key>StandardErrorPath</key>
	<string>${err_log}</string>
	<key>EnvironmentVariables</key>
	<dict>
${env_xml}
	</dict>
</dict>
</plist>
PLIST
}

# Same-host dependency probe (recurrence guard for the PATH_VALUE fix): the rendered
# launchd jobs shell out to tmux/claude/bun/lsof (daily-restart + daemon supervisors),
# which resolve ONLY if PATH_VALUE lists their bin dir. Probe resolvability against
# PATH_VALUE and WARN loudly on a miss — never die. This stays a RENDER-ONLY script
# (T32) that must still succeed for foreign-user / CI / hermetic renders, so the probe
# is gated to SAME-HOST renders (RENDER_HOME == running $HOME, mirroring the leak gate)
# and disabled by GA_SKIP_DEP_PROBE=1 for hermetic tests.
probe_launchd_deps() {
  [[ "${GA_SKIP_DEP_PROBE:-}" == "1" ]] && return 0
  [[ "${RENDER_HOME}" == "${HOME}" ]] || return 0
  local tool missing=0
  for tool in tmux claude bun lsof; do
    if ! PATH="${PATH_VALUE}" command -v "${tool}" >/dev/null 2>&1; then
      log "WARN: '${tool}' does not resolve against the rendered PATH — launchd jobs needing it may fail"
      missing=1
    fi
  done
  if [[ "${missing}" -eq 0 ]]; then
    log "dependency probe: tmux/claude/bun/lsof all resolve against the rendered PATH"
  fi
  return 0
}

main() {
  mkdir -p -- "${OUT_DIR}"
  local job dest
  for job in "${JOBS[@]}"; do
    dest="${OUT_DIR}/${LABEL_PREFIX}.${job}.plist"
    # atomic write: render to a temp, mv over the target (never a half file)
    CUR_TMP="${dest}.ga-render.$$"
    render_job "${job}" >"${CUR_TMP}"
    mv -f -- "${CUR_TMP}" "${dest}"
    CUR_TMP=""
    log "rendered ${dest}"
  done

  if command -v plutil >/dev/null 2>&1; then
    for job in "${JOBS[@]}"; do
      plutil -lint -s "${OUT_DIR}/${LABEL_PREFIX}.${job}.plist" \
        || die 5 "plutil lint failed: ${LABEL_PREFIX}.${job}.plist"
    done
    log "plutil lint: ${#JOBS[@]} plists valid"
  else
    log "plutil not found — lint skipped (non-macOS host?)"
  fi

  # T32 leak gate: a FOREIGN-user render (target home != running $HOME) must
  # contain ZERO authoring-user paths — loud-fail, never a silent leak
  if [[ "${RENDER_HOME}" != "${HOME}" ]]; then
    local leaks
    leaks="$(grep -lF "${HOME}" "${OUT_DIR}/${LABEL_PREFIX}".*.plist 2>/dev/null || true)"
    [[ -z "${leaks}" ]] \
      || die 6 "authoring-user path leaked into foreign render: ${leaks}"
    log "foreign-user render verified: 0 authoring-user path hits (target home=${RENDER_HOME})"
  fi
  probe_launchd_deps
  log "done — ${#JOBS[@]} plists in ${OUT_DIR} (loading stays manual: scripts/daemon-README.md)"
}

main
