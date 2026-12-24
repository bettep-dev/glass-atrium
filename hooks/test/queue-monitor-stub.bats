#!/usr/bin/env bats
# shellcheck disable=SC2154  # BATS_* and run results are set by bats
# The stand-in monitor's start helper. A suite that runs on without the stand-in's port asks the default port, where
# a real monitor may listen.
#
# Run via: bats hooks/test/queue-monitor-stub.bats

# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"

teardown() {
  stop_stub
}

@test "a stand-in that gives no port within the wait fails its test with a named reason, its state and its stderr" {
  # shellcheck disable=SC2329  # called by the helper: a stand-in that never writes its port
  python3() { echo 'no such module' >&2; }
  # shellcheck disable=SC2329  # called by the helper: a poll pauses only until the stand-in ended → its state is certain
  sleep() { wait "${STUB_PID}" || true; }
  run start_stub
  [[ "${status}" -ne 0 && "${output}" == *"start_stub: the stand-in monitor gave no port in time (ended); its stderr: no such module"* ]] \
    || { echo "status ${status}: ${output}"; return 1; }
}

@test "a stand-in that stays alive without giving a port is reported as still running" {
  # shellcheck disable=SC2329  # called by the helper; exec → the stand-in keeps the pid the helper stops
  python3() { exec /bin/sleep 60; }
  # shellcheck disable=SC2329  # called by the helper: the port never comes, so the polls need no real pause
  sleep() { :; }
  # not run: its subshell would keep STUB_PID, and the stand-in would outlive the test
  local status=0
  start_stub 2>"${BATS_TEST_TMPDIR}/reason" || status=$?
  [[ "${status}" -ne 0 && "$(<"${BATS_TEST_TMPDIR}/reason")" == *"gave no port in time (still running); its stderr: "* ]] \
    || { echo "status ${status}: $(<"${BATS_TEST_TMPDIR}/reason")"; return 1; }
}

# A host may answer the reverse lookup of 127.0.0.1 only after its resolver gives up, long past the wait for the port.
@test "a host whose reverse lookup of the loopback address hangs still gets the stand-in's port" {
  # shellcheck disable=SC2329  # called by the helper; exec → the stand-in keeps the pid the helper stops
  python3() {
    exec python3 -I -c '
import runpy, socket, sys, time
socket.getfqdn = lambda *_: time.sleep(60)
socket.gethostbyaddr = lambda *_: time.sleep(60)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
' "${@:2}"
  }
  start_stub
  [[ "${ATRIUM_MONITOR_PORT}" =~ ^[0-9]+$ ]]
}
