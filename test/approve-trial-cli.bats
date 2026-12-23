#!/usr/bin/env bats
# shellcheck disable=SC2154,SC2329  # bats injects status/output; the seams are called by the sourced lib
# lib/ga-daemons.sh ga_approve_trial — the `glass-atrium approve-trial <key>` wrapper of
# autoagent/daemon_cycle.py --approve-trial. Hermetic: a sandbox GA_ROOT holding a stub daemon_cycle.py
# that records its argv; the terminal check is a seam. The daemon module's own checks are tested in
# autoagent/test; these rows pin the wrapper: usage, early refusals (exit 18), forwarding, rc passthrough.

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
KEY="$(printf 'a%.0s' {1..64})"

setup() {
  SANDBOX="$(mktemp -d)"
  export GA_ROOT="${SANDBOX}"
  unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT AUTOAGENT_PYTHON_BIN
  # the install's runtime root: no pinned environment unless a test builds one
  export GA_DATA_ROOT="${SANDBOX}/data"
  mkdir -p "${SANDBOX}/autoagent"
  ARGV_LOG="${SANDBOX}/argv.log"
  export ARGV_LOG
  cat >"${SANDBOX}/autoagent/daemon_cycle.py" <<'PY'
import os, sys
with open(os.environ["ARGV_LOG"], "w") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\n")
sys.exit(int(os.environ.get("STUB_RC", "0")))
PY
  # shellcheck source=../lib/ga-daemons.sh
  source "${GA}/lib/ga-daemons.sh"
  IS_TERMINAL=true
  ga_approve_trial_is_terminal() { "${IS_TERMINAL}"; }
}

teardown() {
  # shellcheck source=../scripts/lib/path-guard.sh
  source "${GA}/scripts/lib/path-guard.sh"
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

@test "approve-trial forwards the key to this install's daemon_cycle.py" {
  run ga_approve_trial "${KEY}"
  [ "${status}" -eq 0 ]
  [ "$(cat "${ARGV_LOG}")" = "--approve-trial ${KEY}" ]
}

@test "approve-trial passes the module's exit code through (18 = refused)" {
  STUB_RC=18 run ga_approve_trial "${KEY}"
  [ "${status}" -eq 18 ]
}

# Writes an interpreter at path $1 that records the word $2 in ${SANDBOX}/ran-with, then runs python3.
write_interpreter() {
  mkdir -p "${1%/*}"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "%s" >"%s/ran-with"\nexec python3 "$@"\n' "${2}" "${SANDBOX}" >"${1}"
  chmod +x "${1}"
}

@test "approve-trial runs the module with the install's pinned environment when it has one" {
  write_interpreter "${GA_DATA_ROOT}/venv/bin/python3" environment
  run ga_approve_trial "${KEY}"
  [ "${status}" -eq 0 ]
  [ "$(cat "${ARGV_LOG}")" = "--approve-trial ${KEY}" ]
  [ "$(cat "${SANDBOX}/ran-with" 2>/dev/null)" = "environment" ] || {
    echo "the module did not run under the environment's interpreter"
    false
  }
}

@test "AUTOAGENT_PYTHON_BIN wins over the install's pinned environment" {
  write_interpreter "${GA_DATA_ROOT}/venv/bin/python3" environment
  write_interpreter "${SANDBOX}/own/python3" override
  AUTOAGENT_PYTHON_BIN="${SANDBOX}/own/python3" run ga_approve_trial "${KEY}"
  [ "${status}" -eq 0 ]
  [ "$(cat "${SANDBOX}/ran-with")" = "override" ]
}

@test "approve-trial rejects a missing, extra or malformed key with usage (2) and runs nothing" {
  local args upper_key
  # tr, not ${KEY^^}: bats runs under /bin/bash 3.2 on macOS, which has no case-conversion expansion
  upper_key="$(tr '[:lower:]' '[:upper:]' <<<"${KEY}")"
  for args in "" "${KEY} extra" "${upper_key}" "${KEY:0:63}" "--approve-trial"; do
    # shellcheck disable=SC2086  # word-split on purpose: each row is an argv
    run ga_approve_trial ${args}
    [ "${status}" -eq 2 ]
    [[ "${output}" == *"usage: glass-atrium approve-trial"* ]]
  done
  [ ! -e "${ARGV_LOG}" ]
}

@test "approve-trial refuses inside an agent session (18) and runs nothing" {
  CLAUDECODE=1 run ga_approve_trial "${KEY}"
  [ "${status}" -eq 18 ]
  CLAUDE_CODE_ENTRYPOINT=cli run ga_approve_trial "${KEY}"
  [ "${status}" -eq 18 ]
  [ ! -e "${ARGV_LOG}" ]
}

@test "approve-trial refuses without an interactive terminal (18) and runs nothing" {
  IS_TERMINAL=false
  run ga_approve_trial "${KEY}"
  [ "${status}" -eq 18 ]
  [[ "${output}" == *"no interactive terminal"* ]] || return 1
  [ ! -e "${ARGV_LOG}" ]
}

@test "approve-trial reports a tree without the daemon module (1)" {
  # shellcheck source=../scripts/lib/path-guard.sh
  source "${GA}/scripts/lib/path-guard.sh"
  if ga_guard_path "${SANDBOX}"; then rm -f -- "${SANDBOX:?}/autoagent/daemon_cycle.py"; fi
  run ga_approve_trial "${KEY}"
  [ "${status}" -eq 1 ]
}

@test "the launcher routes approve-trial before the one-subcommand passthrough" {
  run grep -n 'approve-trial' "${GA}/glass-atrium"
  [ "${status}" -eq 0 ]
  local route_line pass_line
  route_line="$(grep -n '"\$1" == "approve-trial"' "${GA}/glass-atrium" | head -1 | cut -d: -f1)"
  pass_line="$(grep -n 'remaining argument => the internal/undocumented passthrough' "${GA}/glass-atrium" | head -1 | cut -d: -f1)"
  [ -n "${route_line}" ] && [ -n "${pass_line}" ] && [ "${route_line}" -lt "${pass_line}" ]
}
