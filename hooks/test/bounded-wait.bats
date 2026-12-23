#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154  # BATS_* and run results are set by bats
# bounded-wait.bats — unit pin for `run_with_deadline`, the hook's bounded wait without a timeout binary:
# a command that ends in time keeps its own status, output and stdin; one still running at the deadline
# is killed with its process group and reported as 124; a signal to the caller ends the command too; no run
# leaves a process behind.
#
# Run via: bats hooks/test/bounded-wait.bats
# Requires: bats, bash 3.2+, perl, pgrep

bats_require_minimum_version 1.5.0

LIB_SH="${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"
# a deadline no other process on the machine sleeps for → its watchdog sleep is findable by command line
SPARE_DEADLINE=287

# The strict-mode caller every row runs is a script file: a `bash -c` shell prints no job notice, so one that
# would reach a hook's stderr would go unseen.
setup() {
  PID_FILE="${BATS_TEST_TMPDIR}/pids"
  : >"${BATS_TEST_TMPDIR}/stdin"
  cat >"${BATS_TEST_TMPDIR}/caller.sh" <<'SH'
set -Eeuo pipefail
trap 'echo ERR-TRAP >&2' ERR
source "$1"
pid_file="$2"
shift 2
[[ -z "${CALLER_TRAP+set}" ]] || trap "${CALLER_TRAP}" TERM

# off the capture pipe → a leaked process fails its row's check instead of holding bats open
start_tree() {
  exec </dev/null >/dev/null 2>&1
  sleep 300 &
  printf '%s\n' "$!" >>"${pid_file}"
  (
    sleep 300 &
    printf '%s\n' "$!" >>"${pid_file}"
    wait
  ) &
  # this grandchild's parent ends at once → no walk down the process tree finds it
  (
    sleep 300 &
    printf '%s\n' "$!" >>"${pid_file}"
  )
}
hang() {
  start_tree
  wait
}
hang_after_nested_call() {
  run_with_deadline 60 true
  hang
}
# "$$" → the caller's pid, also inside the command's subshell; the caller leads its group, so "-$$" is that group
hang_after_signal() {
  start_tree
  kill -s "$1" -- "$2$$"
  wait
}
outlive_signal() {
  kill -s "$1" "$$"
  sleep 0.3
  echo finished
}
# ends after the watchdog is armed → its cancel path runs, not only an early TERM
slow_cat() {
  sleep 0.5
  cat
}
fail_fast() { return 7; }
die_by_signal() { kill -KILL "$(exec sh -c 'echo "${PPID}"')"; }
show_groups() { sh -c 'ps -o pgid= -p "$$"; ps -o pgid= -p "$1"' _ "$$"; }

# call forms, named by CALL
capture() {
  local reply rc=0
  # `|| exit` → the caller's ERR trap, which a command substitution inherits, stays out of its stderr
  reply="$(run_with_deadline "$@" || exit "$?")" || rc=$?
  printf 'captured:%s\n' "${reply}"
  return "${rc}"
}
with_job_control() {
  local rc=0
  set -m
  run_with_deadline "$@" || rc=$?
  [[ $- != *m* ]] || echo "job control kept"
  return "${rc}"
}
forty_times() {
  local i
  for ((i = 0; i < 40; i++)); do run_with_deadline "$@"; done
}
signal_after() {
  run_with_deadline "$@"
  kill -TERM "$$"
}
without_stderr() { run_with_deadline "$@" 2>&-; }

rc=0
"${CALL:-run_with_deadline}" "$@" || rc=$?
# one more child → a notice bash held back for the next command shows
(true)
exit "${rc}"
SH
}

# Runs the call "$@" in the caller, the stdin file given as $1 on its stdin. The caller leads a process group of
# its own → a signal to that group never reaches bats; INT is set to its default, which a background bats ignores.
run_bounded() {
  local stdin_file="$1"
  shift
  : >"${PID_FILE}"
  # shellcheck disable=SC2016  # perl's own variables
  run --separate-stderr perl -e 'setpgrp(0, 0); $SIG{INT} = "DEFAULT"; exec { $ARGV[0] } @ARGV' \
    bash "${BATS_TEST_TMPDIR}/caller.sh" "${LIB_SH}" "${PID_FILE}" "$@" <"${stdin_file}"
}

# 0 when no process runs `sleep <seconds>` any more
has_no_sleep() {
  ! pgrep -f "^sleep $1\$" >/dev/null
}

# 0 when <pid> runs no more: it left the process table, or it is a zombie — killed, and waiting for a
# parent that was killed with it. `kill -0` cannot tell that from a live process; the state can.
has_ended() {
  local state
  state="$(ps -o stat= -p "$1" 2>/dev/null)" || return 0
  state="${state//[[:space:]]/}"
  [[ -z "${state}" || "${state}" == Z* ]]
}

# 0 once "$@" holds, asked every 0.1 s for about five seconds: a signalled process ends a moment
# after the signal is sent, so one look right after the call can still see it. 1 when it never holds.
settles() {
  local tries=50
  until "$@"; do
    tries=$((tries - 1))
    [[ "${tries}" -gt 0 ]] || return 1
    sleep 0.1
  done
}

# 0 when the run <name> ended with <status> and <stdout>, and with nothing on stderr
check_run() {
  [[ "${status}" -eq "$2" && "${output}" == "$3" && -z "${stderr}" ]] || {
    echo "$1: status=${status} output=${output} stderr=${stderr}"
    return 1
  }
}

# 0 once all three processes of start_tree have ended; one that has not is named and killed.
check_tree_ended() {
  local pid count=0 leaked=""
  while IFS= read -r pid; do
    count=$((count + 1))
    settles has_ended "${pid}" || {
      leaked+=" ${pid}"
      kill -KILL "${pid}" 2>/dev/null || true
    }
  done <"${PID_FILE}"
  [[ "${count}" -eq 3 && -z "${leaked}" ]] || {
    echo "$1: ${count} of 3 processes started; still running after the call:${leaked:- none}"
    return 1
  }
}

@test "a command that ends before the deadline keeps its own status, its output and the caller's stdin, and leaves no watchdog behind" {
  local row name call command expected_status expected_output started elapsed
  printf 'stdin line one\nstdin line two\n' >"${BATS_TEST_TMPDIR}/stdin"
  # name | call form | command | expected status | expected stdout
  local rows=(
    "returns in time, reading stdin|run_with_deadline|slow_cat|0|stdin line one
stdin line two"
    "fails fast|run_with_deadline|fail_fast|7|"
    "fails fast, its caller's stderr closed|without_stderr|fail_fast|7|"
    # each cancel meets the watchdog at another point of its start
    "returns at once, many times|forty_times|true|0|"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r -d '' name call command expected_status expected_output <<<"${row}" || true
    expected_output="${expected_output%$'\n'}"
    started="${SECONDS}"
    CALL="${call}" run_bounded "${BATS_TEST_TMPDIR}/stdin" "${SPARE_DEADLINE}" "${command}"
    elapsed=$((SECONDS - started))
    [[ "${status}" -eq "${expected_status}" && "${output}" == "${expected_output}" && -z "${stderr}" && "${elapsed}" -lt 5 ]] || {
      echo "${name}: status=${status} elapsed=${elapsed}s output=${output} stderr=${stderr}"
      return 1
    }
    settles has_no_sleep "${SPARE_DEADLINE}" || {
      echo "${name}: the watchdog's sleep outlived the call"
      return 1
    }
  done
}

@test "a command still running at the deadline is killed with its children and grandchildren and reported as 124" {
  local command started elapsed
  for command in hang hang_after_nested_call; do
    started="${SECONDS}"
    run_bounded "${BATS_TEST_TMPDIR}/stdin" 2 "${command}"
    elapsed=$((SECONDS - started))
    check_tree_ended "${command}" || return 1
    check_run "${command}" 124 "" || return 1
    [[ "${elapsed}" -lt 6 ]] || {
      echo "${command}: took ${elapsed}s"
      return 1
    }
  done
}

@test "the command runs in a process group other than the caller's" {
  local command_group caller_group
  run_bounded "${BATS_TEST_TMPDIR}/stdin" "${SPARE_DEADLINE}" show_groups
  command_group="${lines[0]//[[:space:]]/}" caller_group="${lines[1]//[[:space:]]/}"
  [[ "${status}" -eq 0 && -n "${command_group}" && -n "${caller_group}" && "${command_group}" != "${caller_group}" ]] || {
    echo "status=${status} command group=${command_group} caller group=${caller_group} stderr=${stderr}"
    return 1
  }
}

@test "a signal that ends the caller ends the command first, with its children and grandchildren, and the watchdog" {
  local row signal expected_status started elapsed
  # signal | the status of a caller that signal ended
  for row in "TERM|143" "INT|130" "HUP|129"; do
    IFS='|' read -r signal expected_status <<<"${row}"
    started="${SECONDS}"
    run_bounded "${BATS_TEST_TMPDIR}/stdin" "${SPARE_DEADLINE}" hang_after_signal "${signal}" ""
    elapsed=$((SECONDS - started))
    check_tree_ended "${signal}" || return 1
    check_run "${signal}" "${expected_status}" "" || return 1
    [[ "${elapsed}" -lt 5 ]] || {
      echo "${signal}: took ${elapsed}s"
      return 1
    }
    settles has_no_sleep "${SPARE_DEADLINE}" || {
      echo "${signal}: the watchdog's sleep outlived the call"
      return 1
    }
  done
}

@test "a caller's own answer to TERM holds during the call and after it" {
  local stdin="${BATS_TEST_TMPDIR}/stdin" started
  CALLER_TRAP="echo own-trap" run_bounded "${stdin}" "${SPARE_DEADLINE}" hang_after_signal TERM ""
  check_tree_ended "trapped during the call" || return 1
  check_run "trapped during the call" 143 own-trap || return 1
  started="${SECONDS}"
  CALLER_TRAP="" run_bounded "${stdin}" "${SPARE_DEADLINE}" outlive_signal TERM
  check_run "ignored during the call" 0 finished || return 1
  ((SECONDS - started < 5)) || {
    echo "ignored during the call: took $((SECONDS - started))s, so the watchdog ignored its cancel too"
    return 1
  }
  CALL=signal_after CALLER_TRAP="echo own-trap" run_bounded "${stdin}" "${SPARE_DEADLINE}" true
  check_run "trapped after the call" 0 own-trap || return 1
  CALL=signal_after run_bounded "${stdin}" "${SPARE_DEADLINE}" true
  check_run "not trapped, after the call" 143 "" || return 1
}

@test "a command whose caller is killed outright, alone or with its whole group, still ends at the deadline" {
  local row name target
  for row in "the caller alone|" "the caller's group|-"; do
    IFS='|' read -r name target <<<"${row}" || true
    run_bounded "${BATS_TEST_TMPDIR}/stdin" 2 hang_after_signal KILL "${target}"
    check_run "${name}" 137 "" || return 1
    check_tree_ended "${name}" || return 1
  done
}

@test "no job notice reaches the caller, however the command ends and whichever way it is called" {
  local row name call seconds command expected_status expected_output
  # name | call form | deadline | command | expected status | expected stdout
  for row in \
    "ends in time|run_with_deadline|${SPARE_DEADLINE}|true|0|" \
    "dies by a signal|run_with_deadline|${SPARE_DEADLINE}|die_by_signal|137|" \
    "passes the deadline|run_with_deadline|1|hang|124|" \
    "ends in time, captured|capture|${SPARE_DEADLINE}|true|0|captured:" \
    "dies by a signal, captured|capture|${SPARE_DEADLINE}|die_by_signal|137|captured:" \
    "passes the deadline, captured|capture|1|hang|124|captured:" \
    "passes the deadline, job control on|with_job_control|1|hang|124|job control kept"; do
    IFS='|' read -r name call seconds command expected_status expected_output <<<"${row}"
    CALL="${call}" run_bounded "${BATS_TEST_TMPDIR}/stdin" "${seconds}" "${command}"
    check_run "${name}" "${expected_status}" "${expected_output}" || return 1
  done
}
