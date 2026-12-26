#!/usr/bin/env bash
# ga-wait.sh — take a named lock from a shell, wait for it in order of arrival, or ask who holds it.
# usage() below is the contract. The holder is a process: a lease ends with it, and no lease has an age limit.
# SC2310: the functions called in conditions answer by their status.
# shellcheck disable=SC2310
set -Eeuo pipefail
IFS=$'\n\t'

WAIT_UMASK="$(umask)"
umask 077

# TUNE: the longest wait for a lock unless the caller sets another one.
readonly WAIT_MAX_DEFAULT=1800
readonly EXIT_HELD=1 EXIT_USAGE=64 EXIT_UNREADABLE=69 EXIT_CALLER_GONE=70 EXIT_RAN_OUT=75 EXIT_REFUSED=77

# A library that cannot be loaded, of those it loads itself as well, ends the script by errexit, with the shell's or the
# library's own line on stderr; the status 1 of that end would read as a held lock.
trap 'exit "${EXIT_UNREADABLE}"' EXIT
# shellcheck source-path=SCRIPTDIR source-path=SCRIPTDIR/../hooks/lib source=../hooks/lib/line-store.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../hooks/lib/line-store.sh"
trap - EXIT

WAIT_FORM=""
WAIT_LOCK=""
WAIT_MAX="${WAIT_MAX_DEFAULT}"
WAIT_SAID=0
WAIT_PROGRAM=""

usage() {
  cat <<TEXT
Usage:
  ga-wait.sh ask  <lock>                          who holds it and since when; nothing is held
  ga-wait.sh wait [options] <lock>                returns once nobody holds it; nothing is held
  ga-wait.sh run  [options] <lock> -- <command>   runs the command under the lock and passes on its exit status;
                                                  the lock is held until the command itself is gone. What it leaves in
                                                  the background is not covered
  ga-wait.sh take [options] <lock>                takes the lock for the calling script, a plain statement of it, no
                                                  \$( ); held until that script ends or gives it back
  ga-wait.sh give <lock>                          gives back a lock the calling script took

  <lock>                lower-case letters, digits and inner hyphens, 64 at most; "heavy" is reserved
  --max-wait <seconds>  longest wait (default ${WAIT_MAX_DEFAULT})
  --session, --project, --agent-type <text>   shown by ask as stated by the caller

Inside a lease of the same lock a call goes at once. A second lock beside a held one is refused.

Exit status: 0 done, for ask: free · ${EXIT_HELD} ask: held · ${EXIT_USAGE} usage · ${EXIT_UNREADABLE} the line, a record, the
process table or a library cannot be read · ${EXIT_CALLER_GONE} the caller ended · ${EXIT_RAN_OUT} the wait ran out, nothing was started ·
${EXIT_REFUSED} refused · 127 no such command.
A record that cannot be read (state=damaged) counts as held until a person, not an agent, checks that nothing runs
under the lock and removes its file from ${LINE_DIR}/leases/.
TEXT
}

# One line of fields on stderr: stdout belongs to the command of the run form.
say() {
  local IFS=' '
  (printf 'ga-wait: %s\n' "$*") >&2 || true
}

fail_usage() {
  say "error: $1 (see --help)"
  exit "${EXIT_USAGE}"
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
  say "$@" "lock=${WAIT_LOCK}"
  exit "${status}"
}

set_option() {
  [[ $# -ge 2 ]] || fail_usage "an option has no value"
  case "$1" in
    --max-wait)
      [[ "$2" =~ ^[0-9]{1,7}$ ]] || fail_usage "--max-wait takes whole seconds"
      WAIT_MAX=$((10#$2))
      ;;
    --session) LINE_STATED_SESSION="$(line_print_stated "$2")" ;;
    --project) LINE_STATED_PROJECT="$(line_print_stated "$2")" ;;
    --agent-type) LINE_STATED_AGENT_TYPE="$(line_print_stated "$2")" ;;
    *) fail_usage "unknown option" ;;
  esac
}

set_lock() {
  line_is_name "$1" || fail_usage "a lock's name is lower-case letters, digits and inner hyphens, 64 at most"
  [[ "$1" != heavy ]] || fail_usage "the name heavy is reserved"
  WAIT_LOCK="$1"
}

# Reads the calling process, whose end ends a wait, and this one; status 1 = one of them cannot be read.
load_caller() {
  LINE_CALLER_PID="${PPID}"
  line_process_load "$$" "${PPID}"
  line_process_find "$$" || return 1
  LINE_SELF_START="${LINE_PROCESS_START}"
  line_process_find "${PPID}" || return 1
  LINE_CALLER_START="${LINE_PROCESS_START}"
  [[ -n "${LINE_SELF_START}" && -n "${LINE_CALLER_START}" ]]
}

# A lease belongs to a script. Process 1 and a session's host would hold it for good, and another user's process
# cannot be watched for certain. Reads what load_caller left.
require_holder() {
  if ((PPID == 1)) || [[ "${LINE_PROCESS_UID}" != "${EUID}" ]] \
    || line_process_is_host "${PPID}" "${LINE_PROCESS_NAME}"; then
    finish "${EXIT_REFUSED}" "state=refused" "reason=no-script-to-hold"
  fi
}

say_waiting() {
  ((WAIT_SAID == 0)) || return 0
  WAIT_SAID=1
  say "state=waiting" "lock=${WAIT_LOCK}" ${LINE_ENTRY:+"place=${LINE_PLACE}"} "max-wait=${WAIT_MAX}"
}

# Sleeps one round, or what is left of the longest wait; ends the call when nothing is left.
sleep_round() {
  local left=$((WAIT_MAX - SECONDS))
  if ((left <= 0)); then finish "${EXIT_RAN_OUT}" "state=ran-out" "waited=${SECONDS}"; fi
  say_waiting
  sleep "$((left < LINE_ROUND_SECS ? left : LINE_ROUND_SECS))"
}

# True while the lock is plainly held: such a round needs no short lock.
is_still_held() {
  local state=0
  line_load || return 1
  line_process_check "${LINE_CALLER_PID}" "${LINE_CALLER_START}" || state=$?
  ((state != 1)) || return 1
  state=0
  line_lease_check "${WAIT_LOCK}" || state=$?
  ((state == 0 || state == 2))
}

# Returns with LINE_VERDICT `turn`, the short lock still held, or with `inside`; every other end leaves the script.
wait_turn() {
  line_clock
  while :; do
    if [[ -z "${LINE_ENTRY}" ]] || ! is_still_held; then
      settle_round
      [[ "${LINE_VERDICT}" != turn && "${LINE_VERDICT}" != inside ]] || return 0
    fi
    rest_round
  done
}

# Settles the turn once under the short lock, which stays held on `turn`; a verdict that ends the wait ends the script.
settle_round() {
  line_is_usable || finish "${EXIT_UNREADABLE}" "state=unreadable"
  LINE_VERDICT=behind
  if line_lock "${LINE_ROUND_SECS}"; then
    line_clock
    line_settle "${WAIT_LOCK}"
    [[ "${LINE_VERDICT}" == turn ]] || line_unlock
  fi
  case "${LINE_VERDICT}" in
    turn | inside | held | behind) ;;
    second | too-many) finish "${EXIT_REFUSED}" "state=refused" "reason=${LINE_VERDICT}" ;;
    caller-gone) finish "${EXIT_CALLER_GONE}" "state=caller-gone" ;;
    *) finish "${EXIT_UNREADABLE}" "state=${LINE_VERDICT}" ;;
  esac
}

# Sleeps a round and renews this call's sign of life. After a gap of its own, as when the machine slept, it rests once
# more, so the others can renew theirs before it judges them.
rest_round() {
  local before="${LINE_NOW}"
  sleep_round
  line_clock
  line_entry_renew "${WAIT_LOCK}" || true
  if ((LINE_NOW - before > LINE_SIGN_SECS)); then rest_round; fi
}

# An interrupt during the wait leaves nothing behind.
set_wait_traps() {
  trap 'leave; exit 129' HUP
  trap 'leave; exit 130' INT
  trap 'leave; exit 143' TERM
}

# What every form that writes to the line needs first: the folder, the calling process and this one.
enter() {
  line_open || finish "${EXIT_UNREADABLE}" "state=unreadable"
  load_caller || finish "${EXIT_UNREADABLE}" "state=refused" "reason=process-unreadable"
}

ask_lock() {
  local state=1 waiting=0 file
  if [[ -e "${LINE_DIR}" || -L "${LINE_DIR}" ]]; then
    line_load || finish "${EXIT_UNREADABLE}" "state=unreadable"
    for file in "${LINE_DIR}"/entries/[0-9]*; do
      line_record_load "${file}" && [[ "${LINE_RECORD_LOCK}" == "${WAIT_LOCK}" ]] || continue
      ! line_process_check "${LINE_RECORD_PID}" "${LINE_RECORD_START}" || waiting=$((waiting + 1))
    done
    state=0
    line_lease_check "${WAIT_LOCK}" || state=$?
  fi
  printf 'lock=%s\nwaiting=%s\n' "${WAIT_LOCK}" "${waiting}"
  case "${state}" in
    1) printf 'state=free\n' ;;
    3)
      printf 'state=damaged\n'
      return "${EXIT_UNREADABLE}"
      ;;
    2) print_holder uncertain ;;
    *) print_holder held ;;
  esac
}

print_holder() {
  printf 'state=%s\nholder=%s\nholder-start=%s\nsince=%s\n' \
    "$1" "${LINE_RECORD_PID}" "${LINE_RECORD_START}" "${LINE_RECORD_SINCE}"
  printf 'stated-session=%s\nstated-project=%s\nstated-agent-type=%s\n' \
    "${LINE_RECORD_SESSION}" "${LINE_RECORD_PROJECT}" "${LINE_RECORD_AGENT_TYPE}"
  return "${EXIT_HELD}"
}

# Holds nothing and has no entry: any number of calls stand aside for one holder and then run beside each other.
wait_free() {
  local state is_kin_read=0
  [[ -e "${LINE_DIR}" || -L "${LINE_DIR}" ]] || return 0
  load_caller || true
  while :; do
    line_load || finish "${EXIT_UNREADABLE}" "state=unreadable"
    state=0
    # a caller that could not be read at the start cannot be told from another process now
    [[ -z "${LINE_CALLER_START}" ]] || line_process_check "${LINE_CALLER_PID}" "${LINE_CALLER_START}" || state=$?
    ((state != 1)) || finish "${EXIT_CALLER_GONE}" "state=caller-gone"
    if ((is_kin_read == 0)) && line_process_load_kin; then is_kin_read=1; fi
    line_set_standing "${WAIT_LOCK}"
    [[ "${LINE_VERDICT}" != inside ]] || return 0
    [[ "${LINE_VERDICT}" != second ]] || finish "${EXIT_REFUSED}" "state=refused" "reason=second"
    state=0
    line_lease_check "${WAIT_LOCK}" || state=$?
    ((state != 1)) || return 0
    ((state != 3)) || finish "${EXIT_UNREADABLE}" "state=damaged"
    sleep_round
  done
}

# In a child: puts the lease on this child's own process, then turns it into the command "$@". No local but WAIT_PID,
# which hides no variable of the caller from the command.
hold_as_command() {
  local WAIT_PID
  WAIT_PID="$(exec sh -c 'printf "%s\n" "${PPID}"')"
  line_process_load "$$" "${WAIT_PID}"
  if ! line_process_find "${WAIT_PID}" || [[ -z "${LINE_PROCESS_START}" ]] \
    || ! line_lease_give "${WAIT_LOCK}" "${WAIT_PID}" "${LINE_PROCESS_START}" run; then
    finish "${EXIT_UNREADABLE}" "state=refused" "reason=lease-not-recorded"
  fi
  line_unlock
  umask "${WAIT_UMASK}"
  exec "$@"
}

# Takes the turn for a child that then becomes the command: the lease names the command's own process, so it holds
# whatever happens to this one. The child is a foreground one, which keeps the terminal's input and signals.
run_command() {
  local WAIT_STATUS=0
  trap - HUP INT TERM
  # a function alone in the subshell: bash prints that body when a signal ends the command
  (hold_as_command "$@") || WAIT_STATUS=$?
  # a child that was killed on its way left the short lock
  line_unlock
  clear_own_lease
  return "${WAIT_STATUS}"
}

# The next caller would clear the record as well; left behind, it counts as held while the process table cannot be read.
clear_own_lease() {
  local state=0
  line_lock "${LINE_ROUND_SECS}" || return 0
  if line_load; then
    line_lease_check "${WAIT_LOCK}" || state=$?
    ((state != 1)) || line_lease_clear "${WAIT_LOCK}" "${LINE_RECORD_PID}" "${LINE_RECORD_START}" || true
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
  if ! { WAIT_PROGRAM="$(type -P -- "$1")" && is_startable "${WAIT_PROGRAM}"; }; then
    say "error: no such command"
    exit 127
  fi
  enter
  set_wait_traps
  wait_turn
  if [[ "${LINE_VERDICT}" == inside ]]; then
    umask "${WAIT_UMASK}"
    exec "$@"
  fi
  run_command "$@"
}

take_lock() {
  enter
  require_holder
  set_wait_traps
  wait_turn
  [[ "${LINE_VERDICT}" != inside ]] || return 0
  if ! line_lease_give "${WAIT_LOCK}" "${LINE_CALLER_PID}" "${LINE_CALLER_START}" take; then
    finish "${EXIT_UNREADABLE}" "state=refused" "reason=lease-not-recorded"
  fi
  line_unlock
}

give_lock() {
  local state=0
  enter
  line_process_load_kin || finish "${EXIT_UNREADABLE}" "state=refused" "reason=process-unreadable"
  # a dead short lock needs its minute to clear, and a lease not given back would keep the others waiting
  line_lock "$((LINE_LOCK_TTL_SECS + LINE_ROUND_SECS))" || finish "${EXIT_UNREADABLE}" "state=busy"
  if line_load; then line_lease_return "${WAIT_LOCK}" || state=$?; else state=2; fi
  line_unlock
  case "${state}" in
    0) ;;
    1) finish "${EXIT_REFUSED}" "state=refused" "reason=not-the-holder" ;;
    *) finish "${EXIT_UNREADABLE}" "state=unreadable" ;;
  esac
}

main() {
  SECONDS=0
  LINE_DIR="$(line_get_dir)" || finish "${EXIT_UNREADABLE}" "state=unreadable"
  WAIT_FORM="${1:-}"
  case "${WAIT_FORM}" in
    ask | wait | run | take | give) shift ;;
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
  if [[ "${WAIT_FORM}" == run ]]; then
    [[ "${1:-}" == -- && $# -ge 2 ]] || fail_usage "the run form takes -- and a command"
    shift
    run_locked "$@"
    return
  fi
  [[ $# -eq 0 ]] || fail_usage "one lock at a time"
  case "${WAIT_FORM}" in
    ask) ask_lock ;;
    wait) wait_free ;;
    take) take_lock ;;
    *) give_lock ;;
  esac
}

main "$@"
