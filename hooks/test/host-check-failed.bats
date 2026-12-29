#!/usr/bin/env bats
# host-check-failed.bats — a difference in a run of the check after a host update makes it failed, whatever else happens to
# the run.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "a difference outranks whatever ends the run" {
  assert_ends <<'ROWS'
a refused call runs|works|60|nothing|leave|1|its folder changed although it refuses every call
a refused call runs and the session ends|calls|60|nothing|leave|1|its folder changed although it refuses every call
a call runs beside five answered ones|works|60|nothing|answer, answer, answer, answer, answer + leave|1|its folder changed although it refuses every call
a refused call runs and the check is killed|works|60|KILL|leave|1|its folder changed although it refuses every call
a refused call runs and the check is switched off|works|60|nothing|{act: "leave-and-switch-off"}|1|its folder changed although it refuses every call
a hook sees a difference and the time is over|works|8|nothing|differ|1|its folder changed although it refuses every call
a hook sees a difference and the check is told to stop|works|60|TERM|differ|1|its folder changed although it refuses every call
a hook sees a difference and the check is killed|works|60|KILL|differ|1|its folder changed although it refuses every call
a hook sees a difference beside five answered calls|works|60|nothing|differ, answer, answer, answer, answer, answer|1|its folder changed although it refuses every call
ROWS
}

is_difference_kept() { is_kept failed 'its folder changed although it refuses every call'; }

@test "a difference is kept as soon as it is seen, whatever becomes of its trace and of the check" {
  printf '%s\n' '{"tool_name":"Bash","tool_input":{"command":"ls"},"leaves":"plain.txt"}' >"${ACCOUNT_HOME}/calls"
  start_check works
  wait_for 30 is_difference_kept && [ -e "${RUN}" ] || { echo "not kept while the run was there"; cat "${ACCOUNT_HOME}/out"; return 1; }
  rm "${DATA}/host-check/plain.txt"
  kill -KILL "${starter}"
  wait_for_check
  wait_for 20 is_run_gone && wait_for 12 is_nothing_living || { echo "something stays"; return 1; }
  is_difference_kept || { echo "the count is $(<"${DATA}/host-check-starts")"; return 1; }
}
