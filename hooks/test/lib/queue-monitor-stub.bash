#!/usr/bin/env bash
# queue-monitor-stub.bash — drives queue-monitor-stub.py for the owner-queue suites: replies, the stub's start and
# stop, a stand-in Claude process, and bounded polls on what the stub logged. Callers source it at file scope;
# everything lives in BATS_TEST_TMPDIR.
# shellcheck disable=SC2154,SC2312  # BATS_TEST_TMPDIR is assigned by the Bats runner; a masked count fails its compare

QUEUE_STUB_PY="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/queue-monitor-stub.py"

# <status> <body> → the stub's reply to every request without its own n-th reply
set_reply() {
  printf '%s\n%s' "$1" "$2" >"${BATS_TEST_TMPDIR}/reply"
}

# <n> <status> <body> → the stub's reply to its n-th request only
set_nth_reply() {
  printf '%s\n%s' "$2" "$3" >"${BATS_TEST_TMPDIR}/reply.$1"
}

# the stub on a free port → STUB_PID, ATRIUM_MONITOR_PORT; a fresh port file per start → a stopped stub's port is
# never read back, and requests.log keeps every earlier request
start_stub() {
  STUB_COUNT=$((${STUB_COUNT:-0} + 1))
  local port_file="${BATS_TEST_TMPDIR}/port.${STUB_COUNT}" stderr_file="${BATS_TEST_TMPDIR}/stub-stderr.${STUB_COUNT}"
  local state="still running"
  : >>"${BATS_TEST_TMPDIR}/requests.log"
  python3 -I "${QUEUE_STUB_PY}" "${port_file}" \
    "${BATS_TEST_TMPDIR}/requests.log" "${BATS_TEST_TMPDIR}/reply" >/dev/null 2>"${stderr_file}" 3>&- &
  STUB_PID=$!
  poll_until 100 test -s "${port_file}"
  # an empty port reads as unset → the config reader would hand out the default port, a live monitor's
  if [[ ! -s "${port_file}" ]]; then
    if is_ended "${STUB_PID}"; then state=ended; fi
    printf 'start_stub: the stand-in monitor gave no port in time (%s); its stderr: %s\n' \
      "${state}" "$(cat "${stderr_file}")" >&2
    return 1
  fi
  ATRIUM_MONITOR_PORT="$(cat "${port_file}")"
  export ATRIUM_MONITOR_PORT
}

stop_stub() {
  if [[ -n "${STUB_PID:-}" ]]; then
    kill "${STUB_PID}" 2>/dev/null || true
    wait "${STUB_PID}" 2>/dev/null || true
  fi
  STUB_PID=""
}

# a live stand-in for the session's own Claude process → OWNER_PID, CLAUDE_PID
start_owner() {
  sleep 300 >/dev/null 2>&1 3>&- &
  OWNER_PID=$!
  OWNER_PIDS="${OWNER_PIDS:-} ${OWNER_PID}"
  export CLAUDE_PID="${OWNER_PID}"
}

request_count() {
  wc -l <"${BATS_TEST_TMPDIR}/requests.log" | tr -d ' '
}

# blocks until the stub has logged $1 requests (at most 10 s); fewer → fails with the count, the background jobs that
# still run, the stub's logs and every error file
await_requests() {
  local file
  poll_until 200 has_requests "$1"
  if has_requests "$1"; then return 0; fi
  {
    printf 'await_requests: %s of %s requests in time; still running:\n' "$(request_count)" "$1"
    jobs -l
    for file in "${BATS_TEST_TMPDIR}"/{requests.log*,stub-stderr.*,*.err}; do
      if [[ -e "${file}" ]]; then printf -- '-- %s\n%s\n' "${file##*/}" "$(<"${file}")"; fi
    done
  } >&2
  return 1
}

has_requests() {
  (($(request_count) >= $1))
}

# → what ended each held ask (reply · time · caller), one line each
held_ends() {
  jq -r '.by' "${BATS_TEST_TMPDIR}/requests.log.held" 2>/dev/null || true
}

# the exit status of background process $1 once it ends (at most 10 s) → AWAITED_STATUS, else "running"
# shellcheck disable=SC2034  # read by the suites that source this file
await_exit() {
  poll_until 200 is_ended "$1"
  AWAITED_STATUS=running
  if kill -0 "$1" 2>/dev/null; then return 0; fi
  AWAITED_STATUS=0
  wait "$1" || AWAITED_STATUS=$?
}

is_ended() {
  ! kill -0 "$1" 2>/dev/null
}

# <polls> <command…> → runs the command 50 ms apart until it succeeds or the polls run out; the caller checks the
# state it waited for
poll_until() {
  local polls="$1" n=0
  shift
  until "$@" || ((n >= polls)); do
    sleep 0.05
    n=$((n + 1))
  done
}
