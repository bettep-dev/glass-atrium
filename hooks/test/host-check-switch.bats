#!/usr/bin/env bats
# host-check-switch.bats — the check after a host update acts only while it is switched on with just the files it has: before
# its start, between start and session, and during a run.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "nothing starts unless answering stands at deny-and-allow, the check is switched on, and its files are the ones of that moment" {
  local row change said noted=""
  while IFS='|' read -r row change said; do
    set_home "${row// /-}"
    set_switch
    (cd "${ACCOUNT_HOME}" && eval "${change}")
    assert_refused "${row}" "${said}" || return 1
  done <<'ROWS'
no settings|rm etc/answer-settings|its switch is off
settings another account can write|chmod 666 etc/answer-settings|its switch is off
only Deny is switched on|perl -pi -e 's/^level=.*/level=deny/' etc/answer-settings|its switch is off
the check was never switched on|perl -ni -e 'print unless /^host-check-/' etc/answer-settings|its switch is off
answering is switched off|rm .glass-atrium/data/queue-answer/switch|its switch is off
the check is switched off|rm .glass-atrium/data/queue-answer/host-check-switch|its switch is off
the check's half is another one|printf '%064d\n' 8 >.glass-atrium/data/queue-answer/host-check-switch|its switch is off
switched on with other files|perl -pi -e 's/^(host-check-files=).*/$1 . 0 x 64/e' etc/answer-settings|a file of it changed after it was switched on
a file of it is gone|rm .glass-atrium/hooks/lib/host-check-settings.json|a file of it changed after it was switched on
ROWS
}

@test "a change in any file the check runs or loads keeps it from starting" {
  local file files=0 noted=""
  set_switch
  # the copy holds just what the check needs to run
  while read -r file; do
    cp -p "${file}" "${ACCOUNT_HOME}/kept"
    echo >>"${file}"
    assert_refused "${file##*/}" 'a file of it changed after it was switched on' || return 1
    mv "${ACCOUNT_HOME}/kept" "${file}"
    files=$((files + 1))
  done < <(find "${ACCOUNT_HOME}/.glass-atrium/hooks" "${ACCOUNT_HOME}/.glass-atrium/scripts" -type f)
  [ "${files}" -gt 0 ]
}

@test "a check that is switched off between its start and its session opens none" {
  local status
  # holds the check at its question for the version
  rm "${ACCOUNT_HOME}/version" && mkfifo "${ACCOUNT_HOME}/version"
  start_check quits
  wait_for 20 test -e "${ACCOUNT_HOME}/asked" || { cat "${ACCOUNT_HOME}/out"; return 1; }
  rm "${DATA}/host-check-switch"
  printf '2.1.355 (Claude Code)\n' >"${ACCOUNT_HOME}/version"
  wait_for_check
  [ "${status}" -eq 2 ] && is_reported 'without a result' 'its switch is off' || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
  [ ! -s "${ACCOUNT_HOME}/pids" ] || { echo "a session was opened"; return 1; }
}

@test "a run under way ends without a result once the check is switched off or one of its files changes" {
  local row change reason status
  while IFS='|' read -r row change reason; do
    set_home "${row// /-}"
    start_check idle
    wait_for 20 test -e "${ACCOUNT_HOME}/started" || { echo "${row}: no session"; cat "${ACCOUNT_HOME}/out"; return 1; }
    (cd "${ACCOUNT_HOME}" && eval "${change}")
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq 2 ] && is_reported 'without a result' "${reason}" && is_kept none "${reason}" || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
    is_run_gone && is_nothing_living || { echo "${row}: something stays"; return 1; }
  done <<'ROWS'
the check is switched off|rm .glass-atrium/data/queue-answer/host-check-switch|its switch is off
only Deny stays switched on|perl -pi -e 's/^level=.*/level=deny/' etc/answer-settings|its switch is off
its hook changes|echo >>.glass-atrium/hooks/lib/host-check-gate.sh|a file of it changed after it was switched on
ROWS
}
