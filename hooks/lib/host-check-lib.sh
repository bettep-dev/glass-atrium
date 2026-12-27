#!/usr/bin/env bash
# host-check-lib.sh — what the programs of the host check share: its fixed places and times, and the list of the
# processes a run started, with their end. Sourced by host-check*.sh alone; no value here comes from the environment.
# shellcheck disable=SC2034,SC2312  # the constants are read by the programs that source this file; those run under pipefail

unset -v CDPATH
CHECK_CODE="$(cd -P -- "${BASH_SOURCE[0]%/*}" && pwd -P)"
readonly CHECK_CODE
# shellcheck source-path=SCRIPTDIR source=permission-answer.sh
source "${CHECK_CODE}/permission-answer.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${CHECK_CODE}/../../scripts/lib/path-guard.sh"

CHECK_HOME="$(get_answer_settings_home)"
readonly CHECK_HOME
readonly CHECK_FOLDER="${CHECK_HOME}/${ANSWER_SETTINGS_HALVES}/host-check" # the session's folder
readonly CHECK_RUN="${CHECK_FOLDER}-run"                                   # there only while a run is
readonly CHECK_SETTINGS="${CHECK_CODE}/host-check-settings.json"
readonly CHECK_HOSTS=("${CHECK_HOME}/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude)
# after the first the starter asks for the end; the second is the watcher's, and leaves its signals room in five minutes
readonly CHECK_RUN_S=270
readonly CHECK_LIMIT_S=285

# the living processes the last look found, kept here too: the run's folder may be gone
CHECK_LIVING=""

find_host() {
  local place
  for place in "${CHECK_HOSTS[@]}"; do
    if [[ -f "${place}" && -x "${place}" ]]; then
      printf '%s\n' "${place}"
      return 0
    fi
  done
  return 1
}

# get_steady_s — the seconds of a clock that nobody can set and that runs on during sleep
get_steady_s() {
  local uptime
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    /usr/bin/env -i /usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC_RAW \
      -e 'printf "%d\n", clock_gettime(CLOCK_MONOTONIC_RAW)'
  else
    IFS=' ' read -r uptime _ </proc/uptime && printf '%s\n' "${uptime%%.*}"
  fi
}

# is_time_left <seconds> — true while less than that has passed since the run's start; false without a readable clock
is_time_left() {
  local started now
  started="$(<"${CHECK_RUN}/started")" && now="$(get_steady_s)" || return 1
  [[ "${started}" =~ ^[0-9]{1,12}$ && "${now}" =~ ^[0-9]{1,12}$ ]] && ((now >= started && now - started < $1))
}

is_watched() {
  local watcher
  watcher="$(<"${CHECK_RUN}/watcher")" && [[ -n "${watcher}" ]] && kill -0 "${watcher}"
} 2>/dev/null

# get_table — every process as one "<number> <parent> <group> <state> <start>" line. The start tells a process from a
# later one with its number; on Linux it is the kernel's own count, as the one ps works out can move by a second.
get_table() {
  local boot
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    LC_ALL=C TZ=UTC0 /bin/ps -axo pid=,ppid=,pgid=,stat=,lstart= \
      | LC_ALL=C awk '{ print $1, $2, $3, $4, $5 "_" $6 "_" $7 "_" $8 "_" $9 }'
  else
    IFS= read -r boot </proc/sys/kernel/random/boot_id
    # a process that ends meanwhile is only missing; a program's name, in parentheses, may hold anything
    { cat /proc/[0-9]*/stat 2>/dev/null || true; } \
      | LC_ALL=C awk -v boot="${boot}" '{ pid = $1; sub(/^.*\) /, ""); print pid, $2, $3, $1, $20 "@" boot }'
  fi
}

# add_process <number> — enters a process in the run's list, so that its end does not depend on a look that found it
add_process() {
  local line
  line="$(get_table | awk -v pid="$1" '$1 == pid { print $1, $3, $5 }')"
  [[ -n "${line}" ]] && printf '%s\n' "${line}" >>"${CHECK_RUN}/roots"
}

# find_processes [<number>] — the living processes of the run, one "<number> <group> <start>" line each: every listed
# one, whoever stands in a listed one's group, and all below them. The process <number>, the calling one and what
# hangs on them alone stay out. Status 1: the processes cannot be read.
find_processes() {
  { printf '%s\n' "${CHECK_LIVING}" && { cat -- "${CHECK_RUN}/roots" "${CHECK_RUN}/living" 2>/dev/null || true; } && get_table; } \
    | LC_ALL=C awk -v self="$$" -v spared="${1:-}" '
      # a group whose leader is alive and not listed took the number later
      function is_member(pid) {
        return (pid " " start[pid]) in listed || (group[pid] in groups &&
          (!(group[pid] in start) || (group[pid] " " start[group[pid]]) in listed))
      }
      NF == 3 && $1 != spared { listed[$1 " " $3]; groups[$2] }
      NF == 5 && $4 !~ /^Z/ { parent[$1] = $2; group[$1] = $3; start[$1] = $5 }
      END {
        if (!(self in start)) exit 1
        for (pid in start) if (pid != spared)
          for (up = pid; up in start && up != self && up + 0 > 1; up = parent[up])
            if (is_member(up)) { print pid, group[pid], start[pid]; break }
      }'
}

# set_living [<number>] — a look at the run's processes, as find_processes reads them; status 1 keeps the last one
set_living() {
  local found
  found="$(find_processes "$@")" || return 1
  CHECK_LIVING="${found}"
  # the file serves the next start, should this program die → its loss does not stop the end
  { printf '%s\n' "${found}" >"${CHECK_RUN}/living.new" && mv -f -- "${CHECK_RUN}/living.new" "${CHECK_RUN}/living"; } 2>/dev/null || true
}

# send_signal <signal> [<number>] — to the whole group of each living process, so that a child born since the look is
# reached too; in the group of <number>, which is spared, to the process alone
send_signal() {
  local pid group
  while IFS=' ' read -r pid group _; do
    if [[ "${group}" == "${2:-}" ]]; then
      kill -s "$1" -- "${pid}" 2>/dev/null || true
    elif ((group > 1 && group != $$)); then
      kill -s "$1" -- "-${group}" 2>/dev/null || true
    fi
  done <<<"${CHECK_LIVING}"
}

# end_run [<number>] — ends every process of the run but <number>, the starter that waits for it, then removes the
# run's folder. Status 1, and the folder stays: something lives on, or the processes cannot be read.
end_run() {
  local signal
  # 0 only looks again: the time a program gets to end by itself
  for signal in TERM 0 0 KILL KILL KILL KILL 0; do
    # shellcheck disable=SC2310  # a failed look is followed by the next
    if set_living "$@"; then
      if [[ -z "${CHECK_LIVING}" ]]; then
        if ga_guard_path "${CHECK_RUN}"; then rm -rf -- "${CHECK_RUN:?}"; fi
        return
      fi
      send_signal "${signal}" "$@"
    fi
    sleep 1 || true
  done
  return 1
}
