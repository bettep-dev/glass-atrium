#!/usr/bin/env bats
# The strict-mode template of the shell agent, taken out of the agent body and run: every script
# written from it inherits how it ends.
#
# Run via: bats scripts/test/agent-shell-template.bats
# Requires: bats >= 1.5.0, bash 3.2+

# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
AGENT_BODY="${GA}/agents/glass-atrium-dev-shell.md"

setup() {
  TEMPLATE="$(awk '
    /^### Strict Mode Template$/ { in_section = 1 }
    in_section && /^```bash$/ { in_code = 1; next }
    in_code && /^```$/ { exit }
    in_code { print }
  ' "${AGENT_BODY}")"
  [[ -n "${TEMPLATE}" ]] || {
    echo "no code block under the template heading of ${AGENT_BODY}"
    return 1
  }
}

@test "a script from the template ends with its own status, or with 128 plus the signal that ended it" {
  local script="${BATS_TEST_TMPDIR}/script.sh" row label line expected
  # shellcheck disable=SC2016  # expanded by the script under test
  local rows=(
    'last line reached|true|0'
    'failed command|false|1'
    'own exit status|exit 7|7'
    'interrupt|kill -s INT "$$"|130'
    'termination|kill -s TERM "$$"|143'
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r label line expected <<<"${row}"
    printf '%s\n' "${TEMPLATE}" "${line}" >"${script}"
    # a background bats passes INT on as ignored, and bash cannot trap a signal ignored at its start
    # shellcheck disable=SC2016  # perl's own variables
    run perl -e '$SIG{INT} = "DEFAULT"; exec { $ARGV[0] } @ARGV' bash "${script}"
    [[ "${status}" -eq "${expected}" ]] || {
      echo "${label}: expected exit ${expected}, got ${status}: ${output}"
      return 1
    }
  done
}

@test "a script from the template stops when its own folder cannot be entered" {
  local home="${BATS_TEST_TMPDIR}/home"
  mkdir "${home}"
  # bash holds the script open → the first line takes the folder away, not the script
  # shellcheck disable=SC2016  # expanded by the script under test
  {
    printf 'mv %q %q\n' "${home}" "${BATS_TEST_TMPDIR}/gone"
    printf '%s\n' "${TEMPLATE}" 'echo "ran on with SCRIPT_DIR=[${SCRIPT_DIR}]"'
  } >"${home}/script.sh"
  run bash "${home}/script.sh"
  [[ "${status}" -ne 0 && "${output}" != *"ran on"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}
