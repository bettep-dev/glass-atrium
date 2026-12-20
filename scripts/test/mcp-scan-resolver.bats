#!/usr/bin/env bats
# mcp-scan-resolver.bats — the token-audit skill's MCP scan starts its PyYAML measurement under the
# interpreter scripts/lib/ga-python.sh names. The resolver lives in the install tree and ships with
# every install, so the scan stops in its precondition probe, with a line that names the file,
# when it is not there.
#
# Hermetic: HOME is the test's own directory; `claude` is a stub that must never be reached.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
SCAN="${GA}/skills/glass-atrium-ops-token-audit/mcp-scan.sh"

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  STUB_BIN="${BATS_TEST_TMPDIR}/bin"
  CALLED="${BATS_TEST_TMPDIR}/claude-called"
  mkdir -p "${HOME}/.claude/skills/glass-atrium-ops-token-audit" "${STUB_BIN}"
  : >"${HOME}/.claude/skills/glass-atrium-ops-token-audit/thresholds.yaml"
  printf '#!/bin/sh\n: >"%s"\nexit 0\n' "${CALLED}" >"${STUB_BIN}/claude"
  chmod +x "${STUB_BIN}/claude"
}

@test "an install tree without the interpreter resolver stops the scan with exit 2 before claude runs" {
  PATH="${STUB_BIN}:${PATH}" run bash "${SCAN}"
  [[ "${status}" -eq 2 ]] || {
    echo "expected exit 2, got ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"ERROR: cannot source the interpreter resolver ${HOME}/.glass-atrium/scripts/lib/ga-python.sh"* ]] || {
    echo "${output}"
    return 1
  }
  [[ ! -e "${CALLED}" ]] || {
    echo "the scan reached claude"
    return 1
  }
}
