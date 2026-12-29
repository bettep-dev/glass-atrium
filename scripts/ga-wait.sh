#!/usr/bin/env bash
# ga-wait.sh — take a named lock from a shell, wait for it in line, or ask who holds it; run a heavy command once the
# machine has room for it; list who holds and who waits; ask whether a process still runs, by its number, or wait for
# its end.
# usage() below is the contract. The holder is a process: a lease ends with it, and no lease has an age limit.
# SC2310: the functions called in conditions answer by their status.
# shellcheck disable=SC2310
set -Eeuo pipefail
IFS=$'\n\t'

# The globals here are named _GA_WAIT_*, those of line-store.sh and line-process.sh _GA_LINE_*: a variable the caller
# exports under the name of one would reach the command of the run form with the value it has here.
_GA_WAIT_UMASK="$(umask)"
umask 077

# TUNE: the longest wait unless the caller sets another one. Below the ten minutes a session's host gives a command in
# the foreground, last look at the machine included: a call the host ends tells its caller nothing.
readonly _GA_WAIT_MAX_DEFAULT=540
# TUNE: the cores one heavy slot stands for. Another project's measurement, not ours: on ten cores two whole test runs
# side by side passed, and four lost tests to time-outs.
readonly _GA_WAIT_SLOT_CORES=5
# TUNE: the percent of the memory that has to be free for the first extra heavy slot, and for every further one. Another
# project's measurement, not ours.
readonly _GA_WAIT_EXTRA_FREE_FIRST=40 _GA_WAIT_EXTRA_FREE_NEXT=50
readonly _GA_WAIT_EXIT_HELD=1 _GA_WAIT_EXIT_USAGE=64 _GA_WAIT_EXIT_UNREADABLE=69
readonly _GA_WAIT_EXIT_CALLER_GONE=70 _GA_WAIT_EXIT_RAN_OUT=75 _GA_WAIT_EXIT_REFUSED=77

# A library that cannot be loaded, of those it loads itself as well, ends the script by errexit, with the shell's or the
# library's own line on stderr; the status 1 of that end would read as a held lock.
trap 'exit "${_GA_WAIT_EXIT_UNREADABLE}"' EXIT
# shellcheck source-path=SCRIPTDIR source-path=SCRIPTDIR/../hooks/lib source=../hooks/lib/line-store.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../hooks/lib/line-store.sh"
trap - EXIT

_GA_WAIT_FORM=""
_GA_WAIT_LOCK=""
_GA_WAIT_MAX="${_GA_WAIT_MAX_DEFAULT}"
_GA_WAIT_SAID=0
_GA_WAIT_PROGRAM=""
_GA_WAIT_JOBS=1
_GA_WAIT_MACHINE=""

usage() {
  cat <<TEXT
Usage:
  ga-wait.sh ask  <lock>                          who holds it and since when; nothing is held
  ga-wait.sh wait [options] <lock>                returns once nobody holds it; nothing is held
  ga-wait.sh run  [options] <lock> -- <command>   runs the command under the lock and passes on its exit status;
                                                  the lock is held until the command itself is gone. What it leaves in
                                                  the background is not covered
  ga-wait.sh run  [options] heavy -- <command>    the same in one of the machine's heavy slots, once the machine has room
  ga-wait.sh take [options] <lock>                takes the lock for the calling script, a plain statement of it, no
                                                  \$( ); held until that script ends or gives it back
  ga-wait.sh give <lock>                          gives back a lock the calling script took
  ga-wait.sh list                                 every holder, then every waiting call in the order they will be
                                                  served, each as lines of its own up to an empty one
  ga-wait.sh pid [--max-wait <seconds>] <number>: whether a process with that number runs (running, ended, unknown); with --max-wait it waits for the end, at most that long. running means the number is in use, not that the process is yours

  <lock>                lower-case letters, digits and inner hyphens, 64 at most
  --max-wait <seconds>  longest wait after a first try that fails (default ${_GA_WAIT_MAX_DEFAULT}); 0 = that try alone
  --session, --project, --agent-type <text>   shown by ask as stated by the caller

Waiting calls are served in this order: one the owner raised, the latest raise first; then by project_order of
[load_limit] in config.toml; then by arrival. A call's project is the repository it is started in: --project moves
nothing.

"heavy" is no lock, and only the run form takes it. The machine has one heavy slot for every ${_GA_WAIT_SLOT_CORES} processor cores, at least
one, unless heavy_slots of [load_limit] sets another number. The first in the line starts once a slot is free and the
machine is neither full nor under strain (machine-state.sh shows its state). GA_HEAVY_JOBS tells the command how many
jobs it may run side by side.

extra_heavy_slots of [load_limit] allows more: with every slot taken, the first in the line starts in an extra one while
the machine is free and ${_GA_WAIT_EXTRA_FREE_FIRST} percent of its memory is, ${_GA_WAIT_EXTRA_FREE_NEXT} once an extra one runs. Extra ones start one at a time.

Inside a lease of the same lock, or inside a heavy slot for heavy, a call goes at once. A second lock beside a held one
is refused. A caller that holds a lock may wait for a heavy slot; one inside a heavy slot gets no lock.
The command of run gets the caller's environment, except exported variables of a name the script's own files set:
apply_lock_acquired, IFS, PROJECT_GUARD_*, _GA_LINE_* and _GA_WAIT_*, and SECONDS with some versions of bash.

Exit status: 0 done, for ask: free, for list: whatever it shows, for pid: ended · ${_GA_WAIT_EXIT_HELD} ask: held, pid: running · ${_GA_WAIT_EXIT_USAGE} usage ·
${_GA_WAIT_EXIT_UNREADABLE} the line, a record, the process table or a library cannot be read · ${_GA_WAIT_EXIT_CALLER_GONE} the caller ended ·
${_GA_WAIT_EXIT_RAN_OUT} the wait ran out, nothing was started · ${_GA_WAIT_EXIT_REFUSED} refused · 127 no such command.
A record that cannot be read (state=damaged) counts as held until a person, not an agent, checks that nothing runs
under the lock and removes its file from ${_GA_LINE_DIR}/leases/.
TEXT
}

# One line of fields on stderr: stdout belongs to the command of the run form.
say() {
  local IFS=' '
  (printf 'ga-wait: %s\n' "$*") >&2 || true
}

fail_usage() {
  say "error: $1 (see --help)"
  exit "${_GA_WAIT_EXIT_USAGE}"
}

# Takes this call's entry and the short lock away, whichever of the two it has.
leave() {
  line_entry_leave
  line_unlock
}

# Leaves the line and ends with status $1 and the fields behind it.
finish() {
  local status="$1"
  shift
  leave
  say "$@" "lock=${_GA_WAIT_LOCK}"
  exit "${status}"
}

set_option() {
  [[ $# -ge 2 ]] || fail_usage "an option has no value"
  case "$1" in
    --max-wait)
      [[ "$2" =~ ^[0-9]{1,7}$ ]] || fail_usage "--max-wait takes whole seconds"
      _GA_WAIT_MAX=$((10#$2))
      ;;
    --session) _GA_LINE_STATED_SESSION="$(line_print_stated "$2")" ;;
    --project) _GA_LINE_STATED_PROJECT="$(line_print_stated "$2")" ;;
    --agent-type) _GA_LINE_STATED_AGENT_TYPE="$(line_print_stated "$2")" ;;
    *) fail_usage "unknown option" ;;
  esac
}

set_lock() {
  line_is_name "$1" || fail_usage "a lock's name is lower-case letters, digits and inner hyphens, 64 at most"
  [[ "$1" != heavy || "${_GA_WAIT_FORM}" == run ]] || fail_usage "heavy is for the run form alone"
  _GA_WAIT_LOCK="$1"
}

# Reads the calling process, whose end ends a wait, and this one; status 1 = one of them cannot be read.
load_caller() {
  _GA_LINE_CALLER_PID="${PPID}"
  line_process_load "$$" "${PPID}"
  line_process_find "$$" || return 1
  _GA_LINE_SELF_START="${_GA_LINE_PROCESS_START}"
  line_process_find "${PPID}" || return 1
  _GA_LINE_CALLER_START="${_GA_LINE_PROCESS_START}"
  [[ -n "${_GA_LINE_SELF_START}" && -n "${_GA_LINE_CALLER_START}" ]]
}

# A lease belongs to a script. Process 1 and a session's host would hold it for good, and another user's process
# cannot be watched for certain. Reads what load_caller left.
require_holder() {
  if ((PPID == 1)) || [[ "${_GA_LINE_PROCESS_UID}" != "${EUID}" ]] \
    || line_process_is_host "${PPID}" "${_GA_LINE_PROCESS_NAME}"; then
    finish "${_GA_WAIT_EXIT_REFUSED}" "state=refused" "reason=no-script-to-hold"
  fi
}

say_waiting() {
  ((_GA_WAIT_SAID == 0)) || return 0
  _GA_WAIT_SAID=1
  say "state=waiting" "lock=${_GA_WAIT_LOCK}" ${_GA_LINE_ENTRY:+"place=${_GA_LINE_PLACE}"} "max-wait=${_GA_WAIT_MAX}" \
    ${_GA_WAIT_MACHINE:+"machine=${_GA_WAIT_MACHINE}"}
}

# Sleeps one round, or what is left of the longest wait; ends the call when nothing is left. The first round starts the
# count and reads no clock: SECONDS moves with the clock's whole seconds, so a second of it can be over at once.
sleep_round() {
  local waited=0 left
  if ((_GA_WAIT_SAID == 0)); then SECONDS=0; else waited="${SECONDS}"; fi
  left=$((_GA_WAIT_MAX - waited))
  if ((left <= 0)); then
    finish "${_GA_WAIT_EXIT_RAN_OUT}" "state=ran-out" "waited=${waited}" \
      ${_GA_WAIT_MACHINE:+"machine=${_GA_WAIT_MACHINE}"}
  fi
  say_waiting
  sleep "$((left < _GA_LINE_ROUND_SECS ? left : _GA_LINE_ROUND_SECS))"
}

# True while the lock, or every heavy slot, is plainly held: such a round needs no short lock.
is_still_held() {
  local state=0
  line_load || return 1
  line_process_check "${_GA_LINE_CALLER_PID}" "${_GA_LINE_CALLER_START}" || state=$?
  ((state != 1)) || return 1
  state=0
  line_lease_find "${_GA_WAIT_LOCK}" || state=$?
  ((state == 0 || state == 2))
}

# Returns with _GA_LINE_VERDICT `turn`, the short lock still held, or with `inside`; every other end leaves the script.
wait_turn() {
  _GA_LINE_REPOSITORY="$(line_get_repository)" || _GA_LINE_REPOSITORY=""
  line_clock
  while :; do
    _GA_WAIT_MACHINE=""
    if [[ -z "${_GA_LINE_ENTRY}" ]] || ! is_still_held; then
      settle_round
      if [[ "${_GA_LINE_VERDICT}" == turn && "${_GA_WAIT_LOCK}" == heavy ]]; then settle_room; fi
      [[ "${_GA_LINE_VERDICT}" != turn && "${_GA_LINE_VERDICT}" != inside ]] || return 0
    fi
    rest_round
  done
}

# Settles the turn once under the short lock, which stays held on `turn`; a verdict that ends the wait ends the script.
settle_round() {
  line_is_usable || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
  _GA_LINE_VERDICT=behind
  if line_lock "${_GA_LINE_ROUND_SECS}"; then
    line_clock
    line_settle "${_GA_WAIT_LOCK}"
    [[ "${_GA_LINE_VERDICT}" == turn ]] || line_unlock
  fi
  case "${_GA_LINE_VERDICT}" in
    turn | inside | held | behind) ;;
    second | too-many) finish "${_GA_WAIT_EXIT_REFUSED}" "state=refused" "reason=${_GA_LINE_VERDICT}" ;;
    caller-gone) finish "${_GA_WAIT_EXIT_CALLER_GONE}" "state=caller-gone" ;;
    *) finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=${_GA_LINE_VERDICT}" ;;
  esac
}

# Whoever is first with a slot free reads the machine, and takes the slot only if there is room. A busy machine takes
# ten seconds to read, too long to hold the short lock: the turn is settled once more behind it. An extra slot is taken
# on that reading only if no heavy command started since: two calls must not start on the same calm moment.
settle_room() {
  local before after
  before="$(line_slots_print)"
  line_unlock
  _GA_LINE_VERDICT=no-room
  has_room || return 0
  settle_round
  [[ "${_GA_LINE_VERDICT}" == turn ]] || return 0
  after="$(line_slots_print)"
  if ((_GA_LINE_EXTRA > 0)) && [[ "${after}" != "${before}" ]]; then
    line_unlock
    _GA_LINE_VERDICT=no-room
  fi
}

# Whether the slot found may be taken: an extra one on clear room alone, a fixed one unless the machine is full or under
# strain, whose state then stays in _GA_WAIT_MACHINE. One that cannot be read shows neither. The sign of life is given
# right before and after: the reading takes most of the time a sign holds.
has_room() {
  local machine
  renew_sign
  machine="$(print_machine)" || machine=""
  renew_sign
  if ((_GA_LINE_EXTRA > 0)); then
    has_clear_room "${machine}"
    return
  fi
  [[ -n "${machine}" ]] || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=machine-unreadable"
  case "${machine%% *}" in
    cpu-full | strained | over-limit)
      _GA_WAIT_MACHINE="${machine%% *}"
      return 1
      ;;
    *) ;;
  esac
}

# Whether $1, as print_machine prints it, shows room for the extra slot found.
has_clear_room() {
  local least="${_GA_WAIT_EXTRA_FREE_NEXT}"
  ((_GA_LINE_EXTRA > 1)) || least="${_GA_WAIT_EXTRA_FREE_FIRST}"
  [[ "$1" =~ ^free\ ([0-9]+)$ ]] && ((100 - BASH_REMATCH[1] >= least))
}

# Prints the machine's state and the percent of its memory in use, `failed` when any reading failed. The two that read
# the machine run in a subshell with no input: the libraries set variables and take some of the caller's away, and the
# caller's environment and input belong to the command.
print_machine() (
  load_machine
  settings="$(machine_get_settings)"
  readings="$(machine_get_readings "${settings}")"
  state="$(machine_get_state "${settings}" <<<"${readings}")"
  memory="$(machine_get_word "${readings}" memory)"
  [[ "${readings}" != *=failed* ]] || memory=failed
  printf '%s %s\n' "${state%% *}" "${memory}"
) </dev/null

print_cores() (
  load_machine
  signs="$(machine_get_signs)"
  machine_get_word "${signs}" cores
) </dev/null

load_machine() {
  [[ -r "${_GA_LINE_LIB_DIR%/*}/hook-utils.sh" && -r "${_GA_LINE_LIB_DIR}/machine-state.sh" ]] || exit 1
  # shellcheck source-path=SCRIPTDIR source=../hooks/hook-utils.sh
  source "${_GA_LINE_LIB_DIR%/*}/hook-utils.sh" || exit 1
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/machine-state.sh
  source "${_GA_LINE_LIB_DIR}/machine-state.sh" || exit 1
}

# Sets how many heavy slots this machine has where no setting says so, and how many jobs the command of one may run:
# its cores, those of one slot at most. A number of cores that cannot be read counts as one.
set_slots() {
  local cores
  cores="$(print_cores)" || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=machine-unreadable"
  [[ "${cores}" =~ ^[1-9][0-9]{0,4}$ ]] || cores=1
  _GA_LINE_SLOTS_DEFAULT=$((cores < _GA_WAIT_SLOT_CORES ? 1 : cores / _GA_WAIT_SLOT_CORES))
  _GA_WAIT_JOBS=$((cores < _GA_WAIT_SLOT_CORES ? cores : _GA_WAIT_SLOT_CORES))
}

renew_sign() {
  line_clock
  line_entry_renew "${_GA_WAIT_LOCK}" || true
}

# Sleeps a round and renews this call's sign of life. After a gap of its own, as when the machine slept, it rests once
# more, so the others can renew theirs before it judges them.
rest_round() {
  local before="${_GA_LINE_NOW}"
  sleep_round
  renew_sign
  if ((_GA_LINE_NOW - before > _GA_LINE_SIGN_SECS)); then rest_round; fi
}

# An interrupt during the wait leaves nothing behind.
set_wait_traps() {
  trap 'leave; exit 129' HUP
  trap 'leave; exit 130' INT
  trap 'leave; exit 143' TERM
}

# What every form that writes to the line needs first: the folder, the settings file, the calling process and this one.
enter() {
  line_open || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
  _GA_LINE_CONFIG="$(line_get_config_file)" || _GA_LINE_CONFIG=""
  load_caller || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=process-unreadable"
}

ask_lock() {
  local state=1 waiting=0 file
  if [[ -e "${_GA_LINE_DIR}" || -L "${_GA_LINE_DIR}" ]]; then
    line_load || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
    for file in "${_GA_LINE_DIR}"/entries/[0-9]*; do
      line_record_load "${file}" && [[ "${_GA_LINE_RECORD_LOCK}" == "${_GA_WAIT_LOCK}" ]] || continue
      ! line_process_check "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}" || waiting=$((waiting + 1))
    done
    state=0
    line_lease_check "${_GA_WAIT_LOCK}" || state=$?
  fi
  printf 'lock=%s\nwaiting=%s\n' "${_GA_WAIT_LOCK}" "${waiting}"
  case "${state}" in
    1) printf 'state=free\n' ;;
    3)
      printf 'state=damaged\n'
      return "${_GA_WAIT_EXIT_UNREADABLE}"
      ;;
    2) print_holder uncertain ;;
    *) print_holder held ;;
  esac
}

print_holder() {
  printf 'state=%s\nholder=%s\nholder-start=%s\nsince=%s\n' \
    "$1" "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}" "${_GA_LINE_RECORD_SINCE}"
  printf 'stated-session=%s\nstated-project=%s\nstated-agent-type=%s\n' \
    "${_GA_LINE_RECORD_SESSION}" "${_GA_LINE_RECORD_PROJECT}" "${_GA_LINE_RECORD_AGENT_TYPE}"
  return "${_GA_WAIT_EXIT_HELD}"
}

# Every holder, then every waiting call in the order they will be served. The waiting ones are read first: a call that
# gets its turn in between shows twice; read the other way round it would not show at all.
list_line() {
  local waiting file name state
  [[ -e "${_GA_LINE_DIR}" || -L "${_GA_LINE_DIR}" ]] || return 0
  _GA_LINE_CONFIG="$(line_get_config_file)" || _GA_LINE_CONFIG=""
  line_clock
  line_load || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
  waiting="$(print_waiting)"
  for file in "${_GA_LINE_DIR}"/leases/*; do
    name="${file##*/}" state=0
    line_lease_check "${name}" || state=$?
    case "${state}" in
      0) print_listed held "lease=${name}" ;;
      2) print_listed uncertain "lease=${name}" ;;
      3) printf 'state=damaged\nlock=%s\nlease=%s\n\n' "${name%.*}" "${name}" ;;
      *) ;;
    esac
  done
  [[ -z "${waiting}" ]] || printf '%s\n\n' "${waiting}"
}

print_waiting() {
  local name place raised file
  line_order_load
  while IFS=' ' read -r name place raised; do
    file="${_GA_LINE_DIR}/entries/${name}"
    # it may have left by now, and an empty line has none
    line_record_load "${file}" || continue
    print_listed waiting "place=${place}" "raised=${raised}" "entry=${name}"
  done <<<"${_GA_LINE_ORDER}"
}

# Prints the record read last. Args: $1=its state, behind it the lines that only its kind has.
print_listed() {
  printf 'state=%s\nlock=%s\n' "$1" "${_GA_LINE_RECORD_LOCK}"
  shift
  printf '%s\n' "$@"
  line_project_find "${_GA_LINE_RECORD_REPOSITORY}"
  printf 'project=%s\nsince=%s\nprocess=%s\nstart=%s\n\n' "${_GA_LINE_WORD:-${_GA_LINE_RECORD_REPOSITORY##*/}}" \
    "${_GA_LINE_RECORD_SINCE}" "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}"
}

# Holds nothing and has no entry: any number of calls stand aside for one holder and then run beside each other.
wait_free() {
  local state is_kin_read=0
  [[ -e "${_GA_LINE_DIR}" || -L "${_GA_LINE_DIR}" ]] || return 0
  load_caller || true
  while :; do
    line_load || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
    state=0
    # a caller that could not be read at the start cannot be told from another process now
    [[ -z "${_GA_LINE_CALLER_START}" ]] \
      || line_process_check "${_GA_LINE_CALLER_PID}" "${_GA_LINE_CALLER_START}" || state=$?
    ((state != 1)) || finish "${_GA_WAIT_EXIT_CALLER_GONE}" "state=caller-gone"
    if ((is_kin_read == 0)) && line_process_load_kin; then is_kin_read=1; fi
    line_set_standing "${_GA_WAIT_LOCK}"
    [[ "${_GA_LINE_VERDICT}" != inside ]] || return 0
    [[ "${_GA_LINE_VERDICT}" != second ]] || finish "${_GA_WAIT_EXIT_REFUSED}" "state=refused" "reason=second"
    state=0
    line_lease_check "${_GA_WAIT_LOCK}" || state=$?
    ((state != 1)) || return 0
    ((state != 3)) || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=damaged"
    sleep_round
  done
}

# In a child: puts the lease on this child's own process, then turns it into the command "$@". No local but
# _GA_WAIT_PID, which hides no variable of the caller from the command.
hold_as_command() {
  local _GA_WAIT_PID
  _GA_WAIT_PID="$(exec sh -c 'printf "%s\n" "${PPID}"')"
  line_process_load "$$" "${_GA_WAIT_PID}"
  if ! line_process_find "${_GA_WAIT_PID}" || [[ -z "${_GA_LINE_PROCESS_START}" ]] \
    || ! line_lease_give "${_GA_LINE_LEASE}" "${_GA_WAIT_PID}" "${_GA_LINE_PROCESS_START}" run; then
    finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=lease-not-recorded"
  fi
  line_unlock
  umask "${_GA_WAIT_UMASK}"
  [[ "${_GA_WAIT_LOCK}" != heavy ]] || export GA_HEAVY_JOBS="${_GA_WAIT_JOBS}"
  exec "$@"
}

# Takes the turn for a child that then becomes the command: the lease names the command's own process, so it holds
# whatever happens to this one. The child is a foreground one, which keeps the terminal's input and signals.
run_command() {
  local _GA_WAIT_STATUS=0
  trap - HUP INT TERM
  # a function alone in the subshell: bash prints that body when a signal ends the command
  (hold_as_command "$@") || _GA_WAIT_STATUS=$?
  # a child that was killed on its way left the short lock
  line_unlock
  clear_own_lease
  return "${_GA_WAIT_STATUS}"
}

# The next caller would clear the record as well; left behind, it counts as held while the process table cannot be read.
clear_own_lease() {
  local state=0
  line_lock "${_GA_LINE_ROUND_SECS}" || return 0
  if line_load; then
    line_lease_check "${_GA_LINE_LEASE}" || state=$?
    ((state != 1)) || line_lease_clear "${_GA_LINE_LEASE}" "${_GA_LINE_RECORD_PID}" "${_GA_LINE_RECORD_START}" || true
  fi
  line_unlock
}

# True when $1 is a program, and so is the interpreter a script names: the shell's own error would print the path.
is_startable() {
  local line="" interpreter _
  [[ -f "$1" && -x "$1" ]] || return 1
  { IFS= read -r -n 512 line <"$1"; } 2>/dev/null || true
  [[ "${line}" == '#!'* ]] || return 0
  IFS=$' \t' read -r interpreter _ <<<"${line:2}"
  [[ -f "${interpreter}" && -x "${interpreter}" ]]
}

run_locked() {
  if ! { _GA_WAIT_PROGRAM="$(type -P -- "$1")" && is_startable "${_GA_WAIT_PROGRAM}"; }; then
    say "error: no such command"
    exit 127
  fi
  enter
  if [[ "${_GA_WAIT_LOCK}" == heavy ]]; then set_slots; fi
  set_wait_traps
  wait_turn
  if [[ "${_GA_LINE_VERDICT}" == inside ]]; then
    umask "${_GA_WAIT_UMASK}"
    exec "$@"
  fi
  run_command "$@"
}

take_lock() {
  enter
  require_holder
  set_wait_traps
  wait_turn
  [[ "${_GA_LINE_VERDICT}" != inside ]] || return 0
  if ! line_lease_give "${_GA_WAIT_LOCK}" "${_GA_LINE_CALLER_PID}" "${_GA_LINE_CALLER_START}" take; then
    finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=lease-not-recorded"
  fi
  line_unlock
}

give_lock() {
  local state=0
  enter
  line_process_load_kin || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=refused" "reason=process-unreadable"
  # a dead short lock needs its minute to clear, and a lease not given back would keep the others waiting
  line_lock "$((_GA_LINE_LOCK_TTL_SECS + _GA_LINE_ROUND_SECS))" || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=busy"
  if line_load; then line_lease_return "${_GA_WAIT_LOCK}" || state=$?; else state=2; fi
  line_unlock
  case "${state}" in
    0) ;;
    1) finish "${_GA_WAIT_EXIT_REFUSED}" "state=refused" "reason=not-the-holder" ;;
    *) finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable" ;;
  esac
}

# Says whether the process with number $1, behind the option of a wait, still runs.
ask_process() {
  local LC_ALL=C state=0
  _GA_WAIT_MAX=""
  if [[ "${1:-}" == --max-wait ]]; then
    set_option "$@"
    shift 2
  fi
  [[ $# -eq 1 && "$1" =~ ^[1-9][0-9]{0,8}$ ]] || fail_usage "pid takes one process number"
  line_process_load_state "$$" "$1"
  line_process_find "$1" || state=$?
  # an unknown process has no start to know it by at the next look
  if [[ -n "${_GA_WAIT_MAX}" ]] && ((state == 0)); then
    wait_process "$1"
  else
    print_process "$1" "${state}" ${_GA_WAIT_MAX:+0}
  fi
}

# Waits for the end of process $1, whose start line_process_find has just read. The first round starts the count and
# reads no clock, as in sleep_round.
wait_process() {
  local state=0 waited=0 left start="${_GA_LINE_PROCESS_START}"
  SECONDS=0
  while ((state != 1)); do
    left=$((_GA_WAIT_MAX - waited))
    if ((left <= 0)); then
      print_process "$1" "${state}" "limit reached" || true
      return "${_GA_WAIT_EXIT_RAN_OUT}"
    fi
    sleep "$((left < _GA_LINE_ROUND_SECS ? left : _GA_LINE_ROUND_SECS))"
    line_process_load_state "$$" "$1"
    state=0
    line_process_check "$1" "${start}" || state=$?
    waited="${SECONDS}"
  done
  print_process "$1" "${state}" "${waited}"
}

# Prints number $1, its state $2 as line_process_find answers it, and $3, how long the call waited, if it did.
print_process() {
  local word=unknown status="${_GA_WAIT_EXIT_UNREADABLE}"
  case "$2" in
    0) word=running status="${_GA_WAIT_EXIT_HELD}" ;;
    1) word=ended status=0 ;;
    *) ;;
  esac
  (printf 'pid=%s\nstate=%s\n%s' "$1" "${word}" "${3:+waited=$3$'\n'}") || true
  return "${status}"
}

main() {
  if [[ "${1:-}" == pid ]]; then
    # needs nothing of the line, so a folder that cannot be used does not stop it
    shift
    ask_process "$@"
  else
    use_line "$@"
  fi
}

# Reads the form, its options and the lock's name, and starts the form.
use_line() {
  _GA_LINE_DIR="$(line_get_dir)" || finish "${_GA_WAIT_EXIT_UNREADABLE}" "state=unreadable"
  _GA_WAIT_FORM="${1:-}"
  case "${_GA_WAIT_FORM}" in
    ask | wait | run | take | give) shift ;;
    list)
      [[ $# -eq 1 ]] || fail_usage "list takes nothing behind it"
      list_line
      return
      ;;
    -h | --help)
      usage
      return 0
      ;;
    *) fail_usage "unknown form" ;;
  esac
  while [[ "${1:-}" == --?* ]]; do
    set_option "$@"
    shift 2
  done
  [[ $# -ge 1 ]] || fail_usage "no lock is named"
  set_lock "$1"
  shift
  start_form "$@"
}

start_form() {
  if [[ "${_GA_WAIT_FORM}" == run ]]; then
    [[ "${1:-}" == -- && $# -ge 2 ]] || fail_usage "the run form takes -- and a command"
    shift
    run_locked "$@"
    return
  fi
  [[ $# -eq 0 ]] || fail_usage "one lock at a time"
  case "${_GA_WAIT_FORM}" in
    ask) ask_lock ;;
    wait) wait_free ;;
    take) take_lock ;;
    *) give_lock ;;
  esac
}

main "$@"
