#!/usr/bin/env bats
# host-check-passed.bats — what a run of the check after a host update needs to pass: five answered calls under the counted
# version, and an end that could be kept.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "a run passes only when every call was answered under the counted version" {
  assert_ends <<'ROWS'
five answered calls|works|60|nothing|answer, answer, answer, answer, answer|0|every call was answered, and nothing different was seen
four answered calls until the time is over|works|12|nothing|answer, answer, answer, answer|2|the time was over
five calls and four answers|works|14|nothing|{}, answer, answer, answer, answer|2|the time was over
one of five under another version|works|60|nothing|answer, answer, answer, answer, answer + other|2|the version of the host is not certain
five answers and only four calls|works|60|nothing|answer, answer, answer, {act: "answer-twice"}|2|the version of the host is not certain
all five under another version than the counted one|works|60|nothing|answer + other, answer + other, answer + other, answer + other, answer + other|2|the version of the host is not certain
ROWS
}

@test "a run whose end cannot be kept has not passed, and its report says nothing that another program wrote into the count" {
  local row act status
  while IFS='|' read -r row act; do
    set_home "${row// /-}"
    jq -nc --arg act "${act}" '("answer", "answer", "answer", "answer", $act) | {act: ., tool_name: "Bash", tool_input: {command: "ls"}}' >"${ACCOUNT_HOME}/calls"
    start_check works
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq 2 ] && is_reported 'without a result' 'every call was answered, and nothing different was seen; its end could not be kept' || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
  done <<'ROWS'
the count is gone|lose-count
another program wrote an end of its own|forge
ROWS
}
