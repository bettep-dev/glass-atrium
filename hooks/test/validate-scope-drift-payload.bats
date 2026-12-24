#!/usr/bin/env bats
# validate-scope-drift-payload.bats — a payload the hook can read no field from.
#
# The hook is advisory and fail-open: it exits 0 whatever it is given. A payload jq prints nothing
# for (empty, not JSON, cut short) ends the same way as one that parses and names no file.
#
# Hermetic: PLAN_FILE points at a temp plan; HOME is redirected so any hook log write stays inside
# the temp dir.

bats_require_minimum_version 1.5.0

HOOK="${BATS_TEST_DIRNAME}/../validate-scope-drift.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK}" ]] || skip "hook not found: ${HOOK}"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  WORK="$(mktemp -d -t scope-drift-payload.XXXXXX)"
  PLAN="${WORK}/plan.md"
  printf '%s\n' '# Plan' '' '## Target Files' '' '- docs/only-this.md' >"${PLAN}"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Args: $1 = the payload, as the hook receives it on stdin.
run_payload() {
  run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" PLAN_FILE="${PLAN}" \
    bash -c 'printf "%s" "$1" | bash "$2"' _ "$1" "${HOOK}"
}

@test "a payload with no field to read → exit 0, nothing printed" {
  local payload
  for payload in '' 'not json' '{"tool_input":' '[]' '{}'; do
    run_payload "${payload}"
    [[ "${status}" -eq 0 ]] || { echo "payload [${payload}] → exit ${status}: ${output}"; return 1; }
    [[ -z "${output}" ]] || { echo "payload [${payload}] printed: ${output}"; return 1; }
  done
}

# The PLAN_FILE leg reads the same one-list rule as the monitor leg.
@test "a plan file with the Target Files heading twice: the comparison is reported as not run" {
  printf '%s\n' '# Plan' '## Target Files' '- docs/only-this.md' '## Notes' '- n' \
    '## Target Files' '- docs/and-this.md' >"${PLAN}"
  run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" PLAN_FILE="${PLAN}" \
    bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ '{"tool_input":{"file_path":"/work/repo/src/elsewhere.ts"}}' "${HOOK}"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output}"; return 1; }
  [[ "${output}" != *SCOPE-070* ]] || { echo "a verdict from two lists: ${output}"; return 1; }
  [[ "${output}" == *"plan comparison did not run"* && "${output}" == *"the plan file"* ]] \
    || { echo "no did-not-run note: ${output}"; return 1; }
}

@test "a plan file with one Target Files heading still gives the drift verdict (control)" {
  run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" PLAN_FILE="${PLAN}" \
    bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ '{"tool_input":{"file_path":"/work/repo/src/elsewhere.ts"}}' "${HOOK}"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output}"; return 1; }
  [[ "${output}" == *SCOPE-070* ]] || { echo "no verdict: ${output}"; return 1; }
  [[ "${output}" != *"plan comparison did not run"* ]] || return 1
}
