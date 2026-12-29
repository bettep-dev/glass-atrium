#!/usr/bin/env bats
# host-check-count.bats — every start of the check after a host update is counted with its end, and the count limits what comes
# after it.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "the state of the set-up holds the day it began, so that one report is enough until it changes" {
  local row count want got
  while IFS='|' read -r row count want; do
    printf '%s' "${count:+${count//, /$'\n'}$'\n'}" >"${DATA}/host-check-starts"
    got="$(ask_library get_setup_state)" || got=none
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
never asked and never started||
the same on three days|setup 2026-01-02 not-signed-in, setup 2026-01-03 not-signed-in, setup 2026-01-05 not-signed-in|not-signed-in 2026-01-02 2026-01-05
another one since|setup 2026-01-02 not-signed-in, setup 2026-01-03 not-known|not-known 2026-01-03 2026-01-03
a start was counted since|setup 2026-01-02 not-signed-in, 1 2026-01-03 2.1.355, 1 none 9 time-over|signed-in 2026-01-03 2026-01-03
the same again after a start|setup 2026-01-02 not-signed-in, 1 2026-01-03 2.1.355, 1 none 9 time-over, setup 2026-01-04 not-signed-in|not-signed-in 2026-01-04 2026-01-04
the count cannot be read|setup 2026-01-02 not-signed-in, setup 2026-01-03|none
ROWS
}

@test "a start killed right after its count has opened no session and stays counted" {
  local status day
  day="$(date +%F)"
  perl -pi -e 's/^add_start$/add_start\nkill -KILL \$\$/' "${CODE}/host-check.sh"
  start_check quits
  wait_for_check
  [ "${status}" -eq 137 ] && [ "$(<"${DATA}/host-check-starts")" = "1 ${day} 2.1.355" ] || { echo "exit ${status}, the count is $(<"${DATA}/host-check-starts")"; return 1; }
  [ "$(tail -n 1 "${ACCOUNT_HOME}/asked")" = "auth status ${PROFILE} ${DATA}/host-check" ] && [ ! -e "${ACCOUNT_HOME}/started" ] || { echo "a session was opened, or the profile was not asked about"; return 1; }
  start_check quits
  wait_for_check
  [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: it was started today already" ] || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

@test "every start is counted, and the count refuses a second one on a day, and on a host version a fourth or one after a difference" {
  local row count version said status before today
  today="$(date +%F)"
  while IFS='|' read -r row count version said; do
    set_home "${row// /-}"
    count="${count//today/${today}}"
    [ -z "${count}" ] || printf '%s\n' "${count//, /$'\n'}" >"${DATA}/host-check-starts"
    [ "${row}" != "the count is a link" ] || { mv "${DATA}/host-check-starts" "${ACCOUNT_HOME}/real" && ln -s "${ACCOUNT_HOME}/real" "${DATA}/host-check-starts"; }
    [ "${row}" != "the count cannot be written" ] || chmod 400 "${DATA}/host-check-starts"
    before="$(cat "${DATA}/host-check-starts" 2>/dev/null)" || true
    printf '%s' "${version}" >"${ACCOUNT_HOME}/version"
    [ -n "${version}" ] || perl -pi -e 's{^(readonly CHECK_ANSWER_S=).*}{${1}2}' "${CODE}/host-check-lib.sh"
    start_check quits
    wait_for_check || { echo "${row}"; return 1; }
    if [ "${said%% *}" = counted ]; then
      [ "${status}" -eq 2 ] && [ -s "${ACCOUNT_HOME}/pids" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
      before="${before}${before:+$'\n'}${said#* } ${today} ${version%% *}"$'\n'"${said#* } none S session-ended"
    else
      [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: ${said}" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
      [ ! -s "${ACCOUNT_HOME}/pids" ] && [ ! -e "${RUN}" ] || { echo "${row}: something was started"; return 1; }
      [[ "${said}" != *today* || ! -e "${ACCOUNT_HOME}/asked" ]] || { echo "${row}: the host was asked"; return 1; }
    fi
    [ "$(sed -E '$s/^([0-9]+ none) [0-9]+ (session-ended)/\1 S \2/' "${DATA}/host-check-starts" 2>/dev/null)" = "${before}" ] || { echo "${row}: the count is $(<"${DATA}/host-check-starts")"; return 1; }
  done <<'ROWS'
the first start||2.1.355 (Claude Code)|counted 1
two on this version and more on others|1 2026-01-02 2.1.354, 1 none 9 time-over, 2 2026-01-03 2.1.355, 2 none 9 time-over, 3 2026-01-04 2.1.355, 3 none - time-over, 4 2026-01-05 2.1.354, 5 2026-01-06 2.1.354, 5 none 9 time-over|2.1.355 (Claude Code)|counted 6
one today on another version|1 today 2.1.354, 1 none 9 time-over|2.1.355 (Claude Code)|it was started today already
three on this version|1 2026-01-02 2.1.355, 1 none 9 time-over, 2 2026-01-03 2.1.355, 2 none 9 time-over, 3 2026-01-04 2.1.355, 3 none 9 time-over|2.1.355 (Claude Code)|it was started 3 times on this version of the host already
a difference on this version|1 2026-01-02 2.1.355, 1 failed 9 folder-changed, 2 2026-01-03 2.1.354, 2 passed 9 answered|2.1.355 (Claude Code)|it failed on this version of the host already
a difference on another version|1 2026-01-02 2.1.354, 1 failed 9 folder-changed, 2 2026-01-03 2.1.355, 2 passed 9 answered|2.1.355 (Claude Code)|counted 3
another end after a difference|1 2026-01-02 2.1.355, 1 failed 9 folder-changed, 1 none 60 time-over|2.1.355 (Claude Code)|it failed on this version of the host already
a difference after another end|1 2026-01-02 2.1.355, 1 passed 9 answered, 1 failed 9 folder-changed|2.1.355 (Claude Code)|it failed on this version of the host already
a line of the count is missing|1 2026-01-02 2.1.355, 3 2026-01-04 2.1.355|2.1.355 (Claude Code)|its count of starts cannot be read
a line of the count holds more|1 2026-01-02 2.1.355 again|2.1.355 (Claude Code)|its count of starts cannot be read
an end of another run|1 2026-01-02 2.1.355, 2 none 9 time-over|2.1.355 (Claude Code)|its count of starts cannot be read
an end with words of its own|1 2026-01-02 2.1.355, 1 failed 9 folder-changed call this number|2.1.355 (Claude Code)|its count of starts cannot be read
something left behind by an earlier run|1 2026-01-02 2.1.355, 1 none 9 time-over left|2.1.355 (Claude Code)|counted 2
an end of an unknown kind|1 2026-01-02 2.1.355, 1 fine 9 time-over|2.1.355 (Claude Code)|its count of starts cannot be read
an end without its time|1 2026-01-02 2.1.355, 1 none time-over|2.1.355 (Claude Code)|its count of starts cannot be read
an end before any start|0 none 9 time-over|2.1.355 (Claude Code)|its count of starts cannot be read
a state of the set-up of an unknown kind|setup 2026-01-02 fine|2.1.355 (Claude Code)|its count of starts cannot be read
asked today already, not signed in|1 2026-01-02 2.1.355, 1 none 9 time-over, setup today not-signed-in|2.1.355 (Claude Code)|its profile is not signed in, as the host said earlier today. To go on: glass-atrium queue-answer check-setup
asked today already, not known|setup today not-known|2.1.355 (Claude Code)|the host does not say whether its profile is signed in, asked earlier today. To go on: glass-atrium queue-answer check-setup
asked on another day|setup 2026-01-02 not-signed-in|2.1.355 (Claude Code)|counted 1
signed in since it was asked today|setup today not-signed-in, setup today signed-in|2.1.355 (Claude Code)|counted 1
set up since it was refused today|1 2026-01-02 2.1.354, 1 none 9 time-over, setup today not-set-up|2.1.355 (Claude Code)|counted 2
the count cannot be written|1 2026-01-02 2.1.355, 1 none 9 time-over|2.1.355 (Claude Code)|the start cannot be counted
the count is a link|1 2026-01-02 2.1.355|2.1.355 (Claude Code)|its count of starts cannot be read
the host names no version||Claude Code|the host does not say its version
the host hangs when asked|||the host does not say its version
ROWS
}

@test "a run that died with its watcher gets its end at the next start, also when that start is refused" {
  local row left want
  while IFS='|' read -r row left want; do
    set_home "${row// /-}"
    [ -z "${left}" ] || : >"${DATA}/host-check/${left}"
    printf '1 2026-01-02 2.1.354\n1 none 9 time-over\n2 %s 2.1.355\n' "$(date +%F)" >"${DATA}/host-check-starts"
    start_check quits
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq 3 ] && [ "$(tail -n +4 "${DATA}/host-check-starts")" = "2 ${want}" ] || { echo "${row}: exit ${status}, $(<"${DATA}/host-check-starts")"; return 1; }
  done <<'ROWS'
nothing in its folder||none - both-gone
something in its folder|plain.txt|failed - folder-changed
ROWS
}
