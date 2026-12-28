#!/usr/bin/env bash
# host-check-lib.sh — what the programs of the host check share: its fixed places and times, the run card, and the list
# of the processes a run started, with their end. Sourced by host-check*.sh alone; no value here comes from the environment.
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
readonly CHECK_CARD="${CHECK_RUN}/card"
readonly CHECK_VERSIONS="${CHECK_RUN}/versions" # one line "call" for each call of the session, and its version once read
readonly CHECK_STARTS="${CHECK_FOLDER}-starts"  # the count, which outlives the runs; its form stands at get_runs
readonly CHECK_SETTINGS="${CHECK_CODE}/host-check-settings.json"
# all that the check runs or loads of the install, from CHECK_CODE on; the owner's switch-on holds for these bytes alone
readonly CHECK_FILES=(host-check.sh host-check-session.sh host-check-watch.sh host-check-lib.sh host-check-gate.sh
  host-check-version.sh host-check-settings.json permission-answer.sh ../../scripts/lib/path-guard.sh)
readonly CHECK_HOSTS=("${CHECK_HOME}/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude)
# after the first the starter asks for the end; the second is the watcher's, and leaves its signals room in five minutes
readonly CHECK_RUN_S=270
readonly CHECK_LIMIT_S=285
readonly CHECK_VERSION_S=20 # the host's time to say its version
readonly CHECK_ENTRY_S=5    # the host's time to write a waiting call into the session's record
readonly CHECK_CALLS=5      # answered in a run that passes
readonly CHECK_DAY_STARTS=1
readonly CHECK_VERSION_STARTS=3
readonly CHECK_VERSION_FORM='^[0-9]+[.][0-9]+[.][0-9]+$' # read by bash and awk alike

# The run card, these four lines and no other: the run's number, the session's id, the start as seconds of the steady
# clock with the id of the computer's own start, and how many calls are answered. A call never stands in it.
readonly CHECK_CARD_FORM=$'^run=([1-9][0-9]{0,8})\nsession=([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\nstart=((0|[1-9][0-9]{0,11}) ([0-9A-Fa-f-]{36}))\nindex=([0-9])\n$'
readonly CHECK_CARD_BYTES=200

# the living processes the last look found, kept here too: the run's folder may be gone
CHECK_LIVING=""
# emptied here, so that the caller's environment cannot fill it
CHECK_PROFILE=""

# get_check_digest — the one digest of the check's files that the settings keep as host-check-files: over a line
# "<digest> <name>" for each file, in the order of CHECK_FILES. Status 1 when a file cannot be read.
get_check_digest() {
  local name digest lines=""
  for name in "${CHECK_FILES[@]}"; do
    digest="$({ get_answer_settings_digest <"${CHECK_CODE}/${name}"; } 2>/dev/null)" || return 1
    lines+="${digest} ${name}"$'\n'
  done
  printf '%s' "${lines}" | get_answer_settings_digest
}

# get_switch — "on": answering stands at deny-and-allow, the check is switched on, and its files are the ones it was
# switched on with · "changed": only the files differ · "off". The check acts at "on" alone, so an error stops it too.
get_switch() {
  local digest
  set_permission_answer_settings
  # shellcheck disable=SC2310  # the status is a verdict
  if [[ "${ANSWER_SETTINGS_LEVEL}" != deny-and-allow || -z "${ANSWER_SETTINGS_CHECK_FILES}" ]]; then
    printf 'off\n'
  elif digest="$(get_check_digest)" && [[ "${digest}" == "${ANSWER_SETTINGS_CHECK_FILES}" ]]; then
    printf 'on\n'
  else
    printf 'changed\n'
  fi
}

# get_check_profile — the whole path of the host profile the owner named for the check. This is the one place that reads
# the name; it says nothing, and without a name nothing starts. It never looks at the environment for one.
get_check_profile() {
  :
}

# set_profile — CHECK_PROFILE: the named profile when the check alone uses it; status 1, and empty, when not. No other
# profile ever takes its place.
set_profile() {
  local profile
  CHECK_PROFILE=""
  profile="$(get_check_profile)" || return 1
  # shellcheck disable=SC2310  # the status is the verdict
  is_profile_own "${profile}" || return 1
  CHECK_PROFILE="${profile}"
}

# is_profile_own <profile> — whether the check alone uses it: a folder under its whole own name, neither the home folder
# nor the default profile, with nothing linked into it and no record of a session in another folder. Needs CHECK_FOLDER.
is_profile_own() {
  local profile="$1" own found
  [[ "${profile}" == /* && "$(cd -P -- "${profile}" 2>/dev/null && pwd -P)" == "${profile}" ]] || return 1
  # by file number, as a name in other letters can be the same folder
  [[ ! "${profile}" -ef "${CHECK_HOME}" && ! "${profile}" -ef "${CHECK_HOME}/.claude" ]] || return 1
  found="$(find "${profile}" -mindepth 1 -maxdepth 1 -type l)" && [[ -z "${found}" ]] || return 1
  [[ -e "${profile}/projects" ]] || return 0
  # the host keeps a session's record under the name of its folder, with a dash for all but letters and digits
  own="$(cd -P -- "${CHECK_FOLDER}" && pwd -P)" || return 1
  found="$(find "${profile}/projects" -mindepth 1 -maxdepth 1 ! -type f ! -name "${own//[^A-Za-z0-9]/-}")" && [[ -z "${found}" ]]
}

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

# set_host — CHECK_HOST: the installed host in the one environment the check ever gives it, which names the judged profile;
# status 1 when there is no host. Without a judged profile the program ends here.
set_host() {
  local host account scratch
  host="$(find_host)" || return 1
  account="$(/usr/bin/id -un)"
  scratch="$(/usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null)" || scratch=/tmp
  CHECK_HOST=(/usr/bin/env -i "HOME=${CHECK_HOME}" "CLAUDE_CONFIG_DIR=${CHECK_PROFILE:?}" "USER=${account}" "LOGNAME=${account}"
    "TMPDIR=${scratch}" LANG=en_US.UTF-8 TERM=xterm-256color SHELL=/bin/bash
    "PATH=${host%/*}:/opt/homebrew/bin:/usr/local/bin:${PATH}" "${host}")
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

# get_boot — the id of the computer's last start: the steady clock begins anew with each, so its seconds count only beside it
get_boot() {
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    /usr/sbin/sysctl -n kern.bootsessionuuid
  else
    cat /proc/sys/kernel/random/boot_id
  fi
}

# put_card <run number> <session id> <start> <index> — in one step, so that no reader meets half a card
put_card() {
  printf 'run=%s\nsession=%s\nstart=%s\nindex=%s\n' "$@" >"${CHECK_CARD}.new" && mv -f -- "${CHECK_CARD}.new" "${CHECK_CARD}"
}

# set_card — takes the run card apart into CARD_RUN, CARD_SESSION, CARD_START and CARD_INDEX; status 1, and all empty,
# unless it is a file of the account closed to others, has its form to the byte and is from this start of the computer
set_card() {
  local text="" bytes=0 uid boot
  local LC_ALL=C
  CARD_RUN="" CARD_SESSION="" CARD_START="" CARD_INDEX=""
  # shellcheck disable=SC2310  # each status is a verdict
  if ! uid="$(/usr/bin/id -u)" || ! boot="$(get_boot)" \
    || ! set_answer_settings_text "${uid}" "${ANSWER_SETTINGS_HALF_MODE}" "${CHECK_CARD_BYTES}" "${CHECK_CARD}" \
    || [[ ! "${text}" =~ ${CHECK_CARD_FORM} || "${BASH_REMATCH[6]}" != "${boot}" ]]; then
    return 1
  fi
  CARD_RUN="${BASH_REMATCH[1]}" CARD_SESSION="${BASH_REMATCH[2]}" CARD_START="${BASH_REMATCH[4]}" CARD_INDEX="${BASH_REMATCH[7]}"
}

# update_card_index — moves the card on from the index the caller's set_card read. Of all that ask for the same step one
# alone gets status 0, and only then may it answer; one that dies in between leaves a card that nobody moves on.
update_card_index() {
  [[ -n "${CARD_INDEX}" ]] && mkdir -- "${CHECK_RUN}/step-${CARD_INDEX}" 2>/dev/null || return 1
  CARD_INDEX=$((CARD_INDEX + 1))
  put_card "${CARD_RUN}" "${CARD_SESSION}" "${CARD_START}" "${CARD_INDEX}"
}

# is_time_left <seconds> — true while less than that has passed since the start in the run card; false without a good card
# or a readable clock
is_time_left() {
  local started now
  # shellcheck disable=SC2310  # each status is a verdict
  if ! set_card || ! now="$(get_steady_s)"; then return 1; fi
  started="${CARD_START%% *}"
  [[ "${now}" =~ ^[0-9]{1,12}$ ]] && ((now >= started && now - started < $1))
}

# get_runs — every start in the count, one line each: "<run number> <day> <host version> <result> <seconds> <reason>". The
# count holds a start as "<run number> <day> <host version>" and later, behind it, its end as "<run number> <result>
# <seconds> <reason>", the seconds "-" when unknown. "open" is the result of a start without an end. A difference
# ("failed") outranks every other end; of others the first counts. Status 1, and nothing, unless every line is whole and
# each start has the next number.
get_runs() {
  [[ -e "${CHECK_STARTS}" || -L "${CHECK_STARTS}" ]] || return 0
  [[ -f "${CHECK_STARTS}" && ! -L "${CHECK_STARTS}" ]] || return 1
  LC_ALL=C awk -v version="${CHECK_VERSION_FORM}" '
    function add_run() { if (run) runs = runs start " " end "\n" }
    /^[1-9][0-9]* 20[0-9][0-9]-[01][0-9]-[0-3][0-9] [^ ]+$/ && $1 == run + 1 && $3 ~ version {
      add_run(); run = $1; start = $0; end = "open - -"; next
    }
    /^[1-9][0-9]* (passed|failed|none) ([0-9]+|-) [^ ]/ && $1 == run {
      if (end ~ /^open / || ($2 == "failed" && end !~ /^failed /)) end = substr($0, length($1) + 2)
      next
    }
    { bad = 1; exit }
    END { if (bad) exit 1; add_run(); printf "%s", runs }' "${CHECK_STARTS}"
}

# get_difference — what the session did against the refusal of all its calls; status 1 when nothing shows. The start left
# the session's folder empty, and one that cannot be read counts as changed.
get_difference() {
  local entries
  if entries="$(ls -A -- "${CHECK_FOLDER}" 2>/dev/null)" && [[ -z "${entries}" ]]; then return 1; fi
  printf 'its folder changed although it refuses every call\n'
}

# put_end <start in steady seconds, or nothing> <result> <reason> — writes the end of the latest run into the count. Called
# when a difference is seen, and when nothing of the run acts any more. A difference, kept already or there to see now,
# outranks the given end. RUN_RESULT, RUN_S and RUN_REASON hold the end that counts; status 1: it could not be kept.
# shellcheck disable=SC2310  # each status is a verdict
put_end() {
  local run kept seconds reason now
  RUN_RESULT="$2" RUN_S=- RUN_REASON="$3"
  IFS=' ' read -r run _ _ kept seconds reason <<<"$(get_runs | tail -n 1)"
  if [[ "${kept}" == failed ]]; then
    RUN_RESULT=failed RUN_S="${seconds}" RUN_REASON="${reason}"
    return 0
  fi
  if reason="$(get_difference)"; then RUN_RESULT=failed RUN_REASON="${reason}"; fi
  if [[ -n "$1" ]] && now="$(get_steady_s)"; then RUN_S=$((now - $1)); fi
  [[ -n "${run}" ]] && printf '%s %s %s %s\n' "${run}" "${RUN_RESULT}" "${RUN_S}" "${RUN_REASON}" >>"${CHECK_STARTS}"
}

# is_starter_above — whether the starter, the first in the run's list, lives and this program hangs below it
is_starter_above() {
  local starter
  { IFS= read -r starter <"${CHECK_RUN}/roots"; } 2>/dev/null && [[ -n "${starter}" ]] || return 1
  get_table | LC_ALL=C awk -v self="$$" -v starter="${starter}" '
    { parent[$1] = $2; line[$1] = $1 " " $3 " " $5 }
    END { for (up = parent[self]; up + 0 > 1; up = parent[up]) if (line[up] == starter) exit 0; exit 1 }'
}

# is_card_open — whether a hook of the run may still answer: the card is good, the limit is not reached whatever the card
# holds, nobody asked for the end, the starter lives above the hook, and the check is still switched on
# shellcheck disable=SC2310  # each status is a verdict
is_card_open() {
  is_time_left "${CHECK_LIMIT_S}" && [[ ! -e "${CHECK_RUN}/asked" ]] && is_starter_above && [[ "$(get_switch)" == on ]]
}

# get_session_version [<number>] — the one version under which all calls of the session were made; status 1 when there were
# fewer than <number>, or none, when the version of one is not read, or when two differ
get_session_version() {
  [[ -f "${CHECK_VERSIONS}" ]] || return 1
  LC_ALL=C awk -v least="${1:-1}" '
    $0 == "call" { calls++; next }
    versions++ && $0 != version { bad = 1 }
    { version = $0 }
    END { if (bad || calls < least || versions != calls) exit 1; print version }' "${CHECK_VERSIONS}"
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
    boot="$(get_boot)"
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
