#!/usr/bin/env bats
# workflow-gate-trace-log-file.bats — what enforce-workflow-verify-stage.sh does when the path of its
# firing log holds something other than a regular file. The trace is a record, never read for a
# verdict, so every row also pins that the verdict and the exit status are what they are without it.
#
# Every assertion is written `[[ ... ]] || return 1`: a bare mid-body `[[ ]]` does not fail a row on
# macOS bash 3.2 (see the sibling suites).

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/enforce-workflow-verify-stage.sh"
SCRIPT="const x = 1;"
# shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/data/workflow-gate-fired.log"
  mkdir -p "${BATS_TEST_TMPDIR}/data"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
}

# Runs the hook on a Workflow envelope wrapping SCRIPT, inside a deadline: a row whose hook waits on
# a pipe ends as a failure, not as a hung suite.
run_hook() {
  jq -n --arg s "${SCRIPT}" '{tool_name:"Workflow",tool_input:{script:$s}}' >"${BATS_TEST_TMPDIR}/payload.json"
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run run_with_deadline 30 env WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}" \
    bash -c '"$1" <"$2" 2>&1' _ "${HOOK_SH}" "${BATS_TEST_TMPDIR}/payload.json"
}

@test "a firing is recorded in a log that is not there yet, and in one that is" {
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(grep -c 'tool_name=Workflow' "${TRACE_LOG}")" -eq 1 ]] || return 1
  [[ "${output}" != *"WFG-TRACE-SKIPPED"* ]] || return 1
  run_hook
  [[ "$(grep -c 'tool_name=Workflow' "${TRACE_LOG}")" -eq 2 ]] || return 1
}

@test "a link at the log path is not written through, and the hook says the firing is not recorded" {
  printf 'kept as it was\n' >"${BATS_TEST_TMPDIR}/other-file"
  ln -s "${BATS_TEST_TMPDIR}/other-file" "${TRACE_LOG}"
  run_hook
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "$(cat "${BATS_TEST_TMPDIR}/other-file")" == "kept as it was" ]] || {
    echo "the link's target was written: $(cat "${BATS_TEST_TMPDIR}/other-file")" >&2
    return 1
  }
  [[ -L "${TRACE_LOG}" ]] || { echo "the link was replaced" >&2; return 1; }
  [[ "${output}" == *"WFG-TRACE-SKIPPED"* ]] || { echo "nothing said: ${output:0:300}" >&2; return 1; }
}

@test "a link to a file that is not there is not followed into creating it" {
  ln -s "${BATS_TEST_TMPDIR}/not-there" "${TRACE_LOG}"
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -e "${BATS_TEST_TMPDIR}/not-there" ]] || { echo "the link's target was created" >&2; return 1; }
  [[ "${output}" == *"WFG-TRACE-SKIPPED"* ]] || return 1
}

@test "a named pipe at the log path does not hold the hook" {
  mkfifo "${TRACE_LOG}"
  run_hook
  [[ "${status}" -eq 0 ]] || { echo "status ${status} (a deadline ends in 124): ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"WFG-TRACE-SKIPPED"* ]] || return 1
}

@test "a directory at the log path costs the trace line only" {
  mkdir "${TRACE_LOG}"
  run_hook
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"WFG-TRACE-SKIPPED"* ]] || return 1
  [[ -z "$(ls -A "${TRACE_LOG}")" ]] || { echo "something was written under the directory" >&2; return 1; }
}

@test "a preview with --lint says nothing about the log, whatever is at its path" {
  ln -s "${BATS_TEST_TMPDIR}/not-there" "${TRACE_LOG}"
  printf '%s\n' "${SCRIPT}" >"${BATS_TEST_TMPDIR}/script.js"
  run env WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}" "${HOOK_SH}" --lint "${BATS_TEST_TMPDIR}/script.js"
  [[ "${output}" != *"WFG-TRACE-SKIPPED"* ]] || return 1
  [[ ! -e "${BATS_TEST_TMPDIR}/not-there" ]] || return 1
}
