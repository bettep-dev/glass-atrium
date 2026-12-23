#!/usr/bin/env bash
# bounded-wait.sh — run_with_deadline, a hook's bounded wait where no timeout binary exists (stock macOS ships none).
# The command may be a shell function, so a hook bounds a whole step of its own, not only one executable.
# A process that leaves the command's group is out of its reach; a nested run_with_deadline ends by its own deadline.
# Bash 3.2+ (macOS stock), sh and sleep.

# An inherited _BOUNDED_WAIT_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _BOUNDED_WAIT_LOADED 2>/dev/null || true
# shellcheck disable=SC2317  # source-context-unaware false positive on this double-source guard
if [[ -n "${_BOUNDED_WAIT_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _BOUNDED_WAIT_LOADED=1

# GNU timeout's status for a command it ended → a missed deadline reads apart from the command's own failure
readonly DEADLINE_STATUS=124

# Runs "$@" on the caller's stdin; a command still running after <seconds> is killed with its process group.
# A TERM, INT or HUP to the caller goes on to that group, and to the caller itself once the command has ended.
# Returns, once the command and the watchdog have ended: the command's own status, or DEADLINE_STATUS past the deadline.
run_with_deadline() {
  local monitor=+m caller_traps caught="" command_pid="" watchdog_pid="" status=0 watchdog_status=0
  [[ $- != *m* ]] || monitor=-m
  # in a command substitution bash lists the outer shell's traps → the call leaves those set there
  caller_traps="$(trap -p TERM INT HUP)"
  _set_passing_traps
  # a closed stderr cannot be duplicated for the command → /dev/null stands in
  if true >&2; then _start_groups "$@"; else _start_groups "$@" 2>/dev/null; fi
  _wait_command || status=$?
  _cancel_watchdog || watchdog_status=$?
  ((watchdog_status != 0)) || status="${DEADLINE_STATUS}"
  [[ "${watchdog_status}" -ne 0 && -z "${caught}" ]] || _kill_rest "${command_pid}"
  set "${monitor}"
  _restore_traps
  return "${status}"
}

# A signal the caller ignores stays ignored, for the command too.
_set_passing_traps() {
  [[ "${caller_traps}" == *"-- '' SIGTERM"* ]] || trap '_pass_signal TERM' TERM
  [[ "${caller_traps}" == *"-- '' SIGINT"* ]] || trap '_pass_signal INT' INT
  [[ "${caller_traps}" == *"-- '' SIGHUP"* ]] || trap '_pass_signal HUP' HUP
}

_pass_signal() {
  caught="$1"
  [[ -z "${command_pid}" ]] || kill -s "$1" -- "-${command_pid}" 2>/dev/null || true
}

# Job control → each background job leads a process group of its own: the command's can be ended whole, and the
# watchdog's outlives a kill of the caller's group, so the deadline still ends the command then.
_start_groups() {
  local seconds="$1"
  shift
  set -m
  # 2>/dev/null → on macOS bash can report its own setpgid of a child as refused, though the group is there;
  # the command writes to the caller's stderr through fd 9
  {
    # explicit stdin → a background job's default stdin is /dev/null
    (
      # off again → the command's own jobs and pipelines stay in its group
      set +m
      trap - ERR
      "$@"
    ) <&0 2>&9 9>&- &
  } 9>&2 2>/dev/null
  command_pid=$!
  { _watch_deadline "${seconds}" "${command_pid}" </dev/null >/dev/null 2>&1 & } 2>/dev/null
  watchdog_pid=$!
  set +m
  # caught before the group was known
  [[ -z "${caught}" ]] || _pass_signal "${caught}"
}

# Sleeps <seconds>, then kills the group <pid> leads; exit 0 only once that kill ran. A TERM while asleep cancels.
_watch_deadline() {
  # TERM → its default, also under a caller that ignores it
  trap - ERR TERM
  # a sleep that fails ends the command early, never leaves it unbounded
  sleep "$1" || true
  trap '' TERM
  kill -KILL -- "-$2"
}

# A caught signal ends one wait early → waits again while the command's first process runs.
# Returns: the command's own status.
_wait_command() {
  local status
  while :; do
    status=0
    # 2>/dev/null → bash's job-death notice never reaches a hook's stderr
    wait "${command_pid}" 2>/dev/null || status=$?
    kill -0 "${command_pid}" 2>/dev/null || break
  done
  return "${status}"
}

# Returns 0 when the watchdog's kill ran, else non-zero; its sleep ends with it.
_cancel_watchdog() {
  local status=0
  kill -TERM -- "-${watchdog_pid}" 2>/dev/null || true
  wait "${watchdog_pid}" 2>/dev/null || status=$?
  _kill_rest "${watchdog_pid}"
  return "${status}"
}

# A signal to a group misses a child still being forked; once the group's first process has ended, that child is
# there to be killed → each group a signal ended gets this second kill.
_kill_rest() {
  kill -KILL -- "-$1" 2>/dev/null || true
}

# The caught signal is sent again under the caller's own traps → it acts on the caller as it would without the call.
_restore_traps() {
  local self
  trap - TERM INT HUP
  # bash's own quoting of its own traps, never outside input
  eval "${caller_traps}"
  [[ -n "${caught}" ]] || return 0
  # this shell's own pid → bash 3.2 has no BASHPID
  self="$(exec sh -c 'printf "%s\n" "${PPID}"')"
  kill -s "${caught}" "${self}"
}
