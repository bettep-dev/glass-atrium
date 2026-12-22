#!/usr/bin/env bats
# shellcheck disable=SC2154  # BATS_* and run results are set by bats
# The stand-in monitor's start helper. A suite that runs on without the stand-in's port asks the default port, where
# a real monitor may listen.
#
# Run via: bats hooks/test/queue-monitor-stub.bats

# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"

@test "a stand-in that gives no port within the wait fails its test with a named reason" {
  # shellcheck disable=SC2329  # called by the helper: a stand-in that never writes its port
  python3() { :; }
  # shellcheck disable=SC2329  # called by the helper: the port never comes, so the polls need no real pause
  sleep() { :; }
  run start_stub
  [[ "${status}" -ne 0 && "${output}" == *"start_stub: the stand-in monitor gave no port"* ]] \
    || { echo "status ${status}: ${output}"; return 1; }
}
