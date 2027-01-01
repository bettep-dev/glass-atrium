#!/usr/bin/env bats
# shellcheck disable=SC2154  # BATS_* and run results are set by bats
# The stand-in monitor and its helpers. A suite that runs on without the stand-in's port asks the default port, where
# a real monitor may listen; one that runs on without the requests it waited for fails later, for a reason not its own.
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

@test "a request shows in the log only once its reply is read, so a reply set after its line is not its own" {
  local writer asked=0 logged
  start_stub
  mkfifo "${BATS_TEST_TMPDIR}/reply.1"
  # the pipe opens when the stand-in opens the reply and holds it at the read → the count is taken before the reply is in
  { request_count >"${BATS_TEST_TMPDIR}/logged-before" && printf '200\nfirst'; } >"${BATS_TEST_TMPDIR}/reply.1" 3>&- &
  writer=$!
  curl -sS --max-time 5 "http://127.0.0.1:${ATRIUM_MONITOR_PORT}/" >"${BATS_TEST_TMPDIR}/answer" || asked=$?
  kill "${writer}" 2>/dev/null || true
  logged="$(<"${BATS_TEST_TMPDIR}/logged-before") then $(request_count)"
  [[ "${asked}" -eq 0 && "$(<"${BATS_TEST_TMPDIR}/answer")" == first && "${logged}" == "0 then 1" ]] || {
    echo "curl ${asked}; logged before the reply was read and after the answer: ${logged}"
    return 1
  }
}

@test "a wait for requests that do not come fails with the count, the jobs that still run, the log and each error file" {
  start_stub
  set_reply 200 '{}'
  curl -sS --max-time 5 "http://127.0.0.1:${ATRIUM_MONITOR_PORT}/the-only-ask" >/dev/null
  echo "the wait gave up" >"${BATS_TEST_TMPDIR}/waiter.err"
  # shellcheck disable=SC2329  # called by the helper: the second request never comes, so the polls need no real pause
  sleep() { :; }
  # not run: its subshell has no background jobs to name
  local status=0 reason part
  await_requests 2 2>"${BATS_TEST_TMPDIR}/reason" || status=$?
  reason="$(<"${BATS_TEST_TMPDIR}/reason")"
  for part in "await_requests: 1 of 2 requests in time" "${STUB_PID} Running" "-- requests.log" '"/the-only-ask"' \
    "-- waiter.err" "the wait gave up"; do
    [[ "${status}" -ne 0 && "${reason}" == *"${part}"* ]] || {
      echo "no '${part}'; status ${status}: ${reason}"
      return 1
    }
  done
}
