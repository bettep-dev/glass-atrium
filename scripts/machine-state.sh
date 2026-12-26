#!/usr/bin/env bash
# machine-state.sh — the state of this machine with its reason, every reading behind it, and the agents that run
# on it, the same for every session that asks. It gives no turn and holds nothing: two sessions can see room at
# the same moment.
# Usage: machine-state.sh           as text
#        machine-state.sh --json    as one JSON object
#        machine-state.sh --log     one record every ten seconds in logs/machine-state.log, for one day
#
# A calm machine answers after one second, a busy one after ten: hooks/lib/machine-state.sh → machine_get_cpu.
# The log is a run in the foreground that ends by itself, no daemon. It holds readings and counts, never a
# command's text; a new run keeps the log before it as machine-state.log.1.
#
# Exit codes:
#   0 = answered, whatever the state
#   2 = usage error
#   4 = a shared library (hooks/hook-utils.sh, hooks/lib/machine-state.sh) missing
# shellcheck disable=SC2310,SC2312  # a reading that fails is the word `failed`, never a status to stop at
set -Eeuo pipefail
IFS=$'\n\t'

SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SELF_DIR
readonly HOOK_UTILS="${SELF_DIR}/../hooks/hook-utils.sh"
readonly MACHINE_LIB="${SELF_DIR}/../hooks/lib/machine-state.sh"
for lib in "${HOOK_UTILS}" "${MACHINE_LIB}"; do
  if [[ ! -r "${lib}" ]]; then
    printf 'machine-state: FATAL: cannot source the shared library %s\n' "${lib}" >&2
    exit 4
  fi
done
# shellcheck source-path=SCRIPTDIR source=../hooks/hook-utils.sh
source "${HOOK_UTILS}" || exit 4
# shellcheck source-path=SCRIPTDIR source=../hooks/lib/machine-state.sh
source "${MACHINE_LIB}" || exit 4

readonly LOG_SECONDS=86400
readonly LOG_STEP_SECONDS=10

# shellcheck disable=SC2016  # jq program text
readonly REPORT_JQ='
def words: split(" ") | map(index("=") as $at | {key: .[:$at], value: (.[$at + 1:] | (tonumber? // .))}) | from_entries;
{state: $state, reason: $reason, readings: ($readings | words), settings: ($settings | words), agents: $agents}'

# shellcheck disable=SC2016  # jq program text
readonly TEXT_JQ='
def with(unit): if type == "number" then "\(.)\(unit)" else . end;
.readings as $r | .settings as $s | .agents as $a |
"state      \(.state): \(.reason)",
"processor  \($r.cpu | with(" %")) in use over \($r.cpu_seconds) s (free up to \($s.cpu_free) %, full from \($s.cpu_full) %)",
"memory     \($r.memory | with(" %")) in use (full from \($s.memory_full) %); \($r.memory_fixed | with(" %")) fixed and compressed, \($r.memory_touched | with(" %")) not unused",
"pressure   \($r.pressure) (1 normal, 2 warning, 4 critical)",
"swap-outs  \($r.swapouts), stored count \($r.swapouts_stored)",
"heat       \($r.heat) (0 none, 1 moderate, 2 and over heavy)",
"signs      \($s.signs) count as strain",
"disk free  \($r.disk_free_mb | if type == "number" then "\(. / 1024 | floor) GB" else . end) in the home folder",
"load       \($r.load) on \($r.cores) cores (shown only)",
"last boot  \($r.boot | if type == "number" then todate else . end)",
(if $a == null then "agents     not read" else
  "agents     \($a.live) live, \($a.builders) of them builders; \($a.here) in this profile, \($a.elsewhere) in other profiles, \($a.unknown) unknown",
  ($a.list[] | "           \(if .type == null then "\(.name // "unknown agent") (no registered type)" elif .name == .type then .type else "\(.type) (\(.name))" end) · \(.project // "unknown project") · session \(.session // "unknown") · since \(.started | if type == "number" then todate else "unknown" end)")
end)'

usage() {
  printf 'Usage: machine-state.sh [--json | --log]\n'
}

main() {
  case "${1:-}" in
    "") get_report | jq -r "${TEXT_JQ}" ;;
    --json) get_report ;;
    --log) run_log ;;
    -h | --help) usage ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
}

# One JSON object: state, reason, readings, settings, agents (null when the markers cannot be read).
get_report() {
  local settings readings state reason agents
  settings="$(machine_get_settings)"
  readings="$(machine_get_readings "${settings}")"
  set_swap_count "${readings}"
  IFS=' ' read -r state reason <<<"$(machine_get_state "${settings}" <<<"${readings}")"
  agents="$(machine_get_agents)" || agents=null
  jq -n --arg state "${state}" --arg reason "${reason}" --arg readings "${readings}" --arg settings "${settings}" \
    --argjson agents "${agents:-null}" "${REPORT_JQ}"
}

# Readings that found no comparable count of swap-outs leave theirs for the next caller.
set_swap_count() {
  [[ "$(machine_get_word "$1" swapouts_stored)" == none ]] || return 0
  machine_set_stored_swapouts "$(machine_get_word "$1" time)" "$(machine_get_word "$1" swapouts)"
}

run_log() {
  local log_file="${HOOK_LOG_DIR}/machine-state.log" start now samples=""
  mkdir -p -- "${HOOK_LOG_DIR}"
  [[ ! -s "${log_file}" ]] || mv -f -- "${log_file}" "${log_file}.1"
  start="$(date +%s)"
  now="${start}"
  while ((now >= start && now - start < LOG_SECONDS)); do
    samples="$(tail -n 30 <<<"${samples}"$'\n'"$(machine_get_cpu_samples "${LOG_STEP_SECONDS}")")"
    build_log_line "${samples}" >>"${log_file}"
    wait_for_step "${now}"
    now="$(date +%s)"
  done
}

# The record of one step: the readings, the processor share over the last one and thirty seconds beside the ten
# the state is judged by, the state word and the number of live agents. Args: $1=samples, oldest first
build_log_line() {
  local cpu settings readings state agents
  cpu="$(printf 'cpu=%s cpu_seconds=%s cpu_1=%s cpu_30=%s' "$(machine_get_average "${LOG_STEP_SECONDS}" <<<"$1")" \
    "${LOG_STEP_SECONDS}" "$(machine_get_average 1 <<<"$1")" "$(machine_get_average 30 <<<"$1")")"
  settings="$(machine_get_settings)"
  readings="$(machine_get_readings "${settings}" "${cpu}")"
  set_swap_count "${readings}"
  IFS=' ' read -r state _ <<<"$(machine_get_state "${settings}" <<<"${readings}")"
  agents="$(hook_get_live_child_count)" || agents=failed
  printf '%s state=%s agents=%s\n' "${readings}" "${state}" "${agents}"
}

# Sampling fills a step by itself; a sampler that failed at once leaves the rest of it to wait.
wait_for_step() {
  local passed
  passed=$(($(date +%s) - $1))
  ((passed < 0 || passed >= LOG_STEP_SECONDS)) || sleep "$((LOG_STEP_SECONDS - passed))"
}

main "$@"
