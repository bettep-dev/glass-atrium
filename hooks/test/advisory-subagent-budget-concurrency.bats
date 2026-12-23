#!/usr/bin/env bats
# advisory-subagent-budget.sh — per-agent counter under parallel tool calls.
#
# One subagent can issue several tool calls at once, so the hook runs concurrently for the same
# agent_id. The read-increment-write is serialized with a per-agent mkdir lock: N parallel calls
# must leave the counter at exactly N, the 70%/80% advisories must still fire once each, and a
# lock left behind by a killed hook must not wedge the counter.
#
# Run via: bats hooks/test/advisory-subagent-budget-concurrency.bats

HOOK_SH="${BATS_TEST_DIRNAME}/../advisory-subagent-budget.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  SANDBOX="$(mktemp -d -t ga-budget-conc.XXXXXX)"
  BUDGET_DIR="${SANDBOX}/counters"
  mkdir -p "${BUDGET_DIR}"
  STUB_WRITER="${SANDBOX}/stub-writer.sh"
  printf '#!/bin/bash\ncat >/dev/null\nexit 0\n' >"${STUB_WRITER}"
  chmod +x "${STUB_WRITER}"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# One hook run; a distinct tool_input per call keeps the no-progress brake out of the way.
# Args: $1=call index. Stderr goes to a per-call file.
hook_once() {
  printf '{"agent_id":"agent-c","tool_name":"Read","tool_input":{"file_path":"/x/%s"}}' "$1" |
    env SUBAGENT_TOOL_BUDGET_DIR="${BUDGET_DIR}" SUBAGENT_TOOL_BUDGET_OFF="" SUBAGENT_TOOL_BUDGET="" \
      SUBAGENT_OVERAGE_WRITER="${STUB_WRITER}" bash "${HOOK_SH}" 2>"${SANDBOX}/err.$1"
}

@test "parallel calls for one agent lose no increment" {
  local i
  for i in $(seq 1 30); do hook_once "${i}" & done
  wait
  [[ "$(tr -cd '0-9' <"${BUDGET_DIR}/agent-c")" -eq 30 ]] || return 1
  [[ ! -d "${BUDGET_DIR}/agent-c.lock" ]]
}

@test "70% and 80% advisories each fire exactly once across parallel calls" {
  local i
  for i in $(seq 1 40); do hook_once "${i}" & done
  wait
  [[ "$(cat "${SANDBOX}"/err.* | grep -c 'crossing 70%')" -eq 1 ]] || return 1
  [[ "$(cat "${SANDBOX}"/err.* | grep -c 'crossing 80%')" -eq 1 ]]
}

@test "a lock left by a killed hook is reclaimed and the count still advances" {
  printf '5\n' >"${BUDGET_DIR}/agent-c"
  mkdir "${BUDGET_DIR}/agent-c.lock"
  SUBAGENT_TOOL_BUDGET_LOCK_TRIES=2 hook_once 1
  [[ "$(tr -cd '0-9' <"${BUDGET_DIR}/agent-c")" -eq 6 ]] || return 1
  [[ ! -d "${BUDGET_DIR}/agent-c.lock" ]]
}
