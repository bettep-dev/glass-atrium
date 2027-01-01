#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154,SC2312  # a row's export stays inside its own bats test; BATS_* and run results are set by bats; a masked status fails its comparison
# The owner queue's listener (SessionStart and Stop hook, bound asyncRewake) against a stand-in monitor: it runs only
# in an interactive main session, announces this session's answered items by count without claiming them, wakes the
# session with one fixed line (exit 2) at most twice per answered set per Claude process, twice more after each of at
# most three nudge-interval passes, until the set changes or a claim or a zero count starts that bound over, yields to
# a newer listener and to a session-run wait, rides out a monitor it cannot reach or that fails, ends quietly on a
# signal, a takeover, a refusal or an unreadable reply, and at its lifetime end wakes the session once more to re-arm.
#
# Run via: bats hooks/test/queue-listener.bats
# Requires: bats, bash 3.2+, jq, curl, python3, perl

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
HOOK="${GA}/hooks/queue-listener.sh"
CLI="${GA}/scripts/atrium-queue.sh"
SESSION_ID="3f1c2b9a-7d4e-4f5a-9b6c-0e1d2c3b4a59"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"
# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"

setup() {
  # the ambient session's own CLAUDE_* values must never reach the hook under test
  unset CLAUDE_CODE_SESSION_ID CLAUDE_PID CLAUDE_JOB_DIR ATRIUM_MONITOR_PORT ATRIUM_QUEUE_WAIT_POLL_S \
    ATRIUM_QUEUE_WAIT_BOUND_S ATRIUM_QUEUE_WAIT_HOLD_S ATRIUM_QUEUE_LISTEN_LIFETIME_S ATRIUM_QUEUE_LISTEN_GRACE_S
  export GA_ROOT="${BATS_TEST_TMPDIR}/ga-root"
  export CLAUDE_CODE_ENTRYPOINT=cli
  export ATRIUM_QUEUE_WAIT_POLL_S=1 ATRIUM_QUEUE_LISTEN_LIFETIME_S=20
  WAKE_LEAD="[ATRIUM-QUEUE] harness: this is the owner-queue wake, not an error —"
  set_reply 200 '{"answeredWaiting":0,"items":[]}'
  start_owner
}

teardown() {
  local pid
  for pid in ${BG_PIDS:-} ${OWNER_PIDS:-}; do
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  done
  stop_stub
}

# [payload extra JSON] → a SessionStart payload of this session
start_payload() {
  local extra="${1:-}"
  [[ -n "${extra}" ]] || extra='{}'
  jq -nc --arg id "${SESSION_ID}" --argjson extra "${extra}" \
    '{hook_event_name: "SessionStart", session_id: $id, source: "startup", cwd: "/tmp"} + $extra'
}

run_hook() {
  run --separate-stderr "${HOOK}" <<<"${1:-$(start_payload)}"
}

# <label> → the hook in the background, its streams in <label>.out / <label>.err; BG_PID set
start_hook() {
  start_payload >"${BATS_TEST_TMPDIR}/payload"
  "${HOOK}" <"${BATS_TEST_TMPDIR}/payload" >"${BATS_TEST_TMPDIR}/$1.out" 2>"${BATS_TEST_TMPDIR}/$1.err" 3>&- &
  BG_PID=$!
  BG_PIDS="${BG_PIDS:-} ${BG_PID}"
}

# the count route's requests, whatever their query
count_asks() {
  jq -r '.path | split("?")[0] | select(. == "/api/queue/pending/count")' "${BATS_TEST_TMPDIR}/requests.log" | wc -l
}

lock_record() {
  readlink "${GA_ROOT}/data/queue/waits/${SESSION_ID}" 2>/dev/null || true
}

expected_wake() {
  printf '%s %s owner queue answer(s) or message(s) wait for this session — fetch them with: %s pending' \
    "${WAKE_LEAD}" "$1" "${GA_ROOT}/scripts/atrium-queue.sh"
}

expected_rearm() {
  printf '%s the listener re-arms and nothing arrived for this session: end the turn with no other action' \
    "${WAKE_LEAD}"
}

@test "the listener exits at once with no monitor call for a subagent, a non-cli or unnamed entrypoint, a background job, a print-mode process or an undecidable session" {
  start_stub
  local bg_parent_file="${BATS_TEST_TMPDIR}/bg-child" row
  # a session process whose parent is a background-job pty host, as `claude --bg` runs one
  bash -c 'sleep 300 & printf "%s\n" "$!" >"$2"; wait' listener-test --bg-pty-host "${bg_parent_file}" \
    >/dev/null 2>&1 3>&- &
  BG_PIDS="${BG_PIDS:-} $!"
  poll_until 100 test -s "${bg_parent_file}"
  BG_PIDS="${BG_PIDS} $(cat "${bg_parent_file}")"
  # a headless run whose entrypoint reads cli, as a `claude -p` child of an interactive session inherits it
  bash -c 'exec -a "claude --model haiku -p" sleep 300' >/dev/null 2>&1 3>&- &
  local print_pid=$!
  BG_PIDS="${BG_PIDS} ${print_pid}"
  for row in subagent sdk-cli no-entrypoint job-dir bg-pty-host print-flag no-pid dead-pid; do
    (
      payload="$(start_payload)"
      case "${row}" in
        subagent)
          payload="$(start_payload '{"agent_id":"a1b2c3"}')"
          export CLAUDE_CODE_SESSION_ID="${SESSION_ID}"
          ;;
        sdk-cli) export CLAUDE_CODE_ENTRYPOINT=sdk-cli ;;
        no-entrypoint) unset CLAUDE_CODE_ENTRYPOINT ;;
        job-dir) export CLAUDE_JOB_DIR="${BATS_TEST_TMPDIR}/job" ;;
        bg-pty-host) CLAUDE_PID="$(cat "${bg_parent_file}")" && export CLAUDE_PID ;;
        print-flag) export CLAUDE_PID="${print_pid}" ;;
        no-pid) unset CLAUDE_PID ;;
        dead-pid) export CLAUDE_PID=999999 ;;
        *) ;;
      esac
      run_hook "${payload}"
      [[ "${status}" -eq 0 && -z "${output}" && "$(request_count)" == 0 && -z "$(lock_record)" ]] || {
        echo "row ${row}: status=${status} out=${output} err=${stderr} requests=$(request_count)"
        exit 1
      }
    ) || return 1
  done
}

@test "answered items wake the session with exit 2 and the fixed count line on stderr, never item text, and nothing is claimed" {
  start_stub
  set_reply 200 '{"answeredWaiting":3,"title":"Merge the release branch tonight?"}'
  run_hook
  [[ "${status}" -eq 2 && "${stderr}" == "$(expected_wake 3)" && -z "${output}" ]] || {
    echo "status=${status} out=${output} err=${stderr}"
    return 1
  }
  local paths bodies
  paths="$(jq -r '.path | split("?")[0]' "${BATS_TEST_TMPDIR}/requests.log" | sort -u)"
  bodies="$(jq -r '.body' "${BATS_TEST_TMPDIR}/requests.log" | jq -Sc . | sort -u)"
  [[ "${paths}" == /api/queue/pending/count &&
    "${bodies}" == "$(jq -nSc --arg s "${SESSION_ID}" --argjson p "${CLAUDE_PID}" '{sessionId: $s, pid: $p}')" &&
    -z "$(lock_record)" ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "with nothing answered the listener polls quietly and at its lifetime end wakes the session once to re-arm, its lock released" {
  start_stub
  start_hook quiet
  # a second ask → the answer before it woke nobody, however late it came
  await_requests 2
  kill -TERM "${BG_PID}"
  await_exit "${BG_PID}"
  # a short lifetime for the re-arm alone → it decides no count of asks
  ATRIUM_QUEUE_LISTEN_LIFETIME_S=3 run_hook
  [[ ! -s "${BATS_TEST_TMPDIR}/quiet.err" && "${status}" -eq 2 && -z "${output}" && "${stderr}" == "$(expected_rearm)" &&
  -z "$(lock_record)" ]] || {
    echo "status=${status} out=${output} err=${stderr} lock=$(lock_record) quiet: $(cat "${BATS_TEST_TMPDIR}/quiet.err")"
    return 1
  }
}

@test "an answer that arrives while the monitor holds the listener's ask wakes the session in that same ask" {
  start_stub
  # a poll, a hold and a lifetime past the ten seconds the test waits → none of their ends can bring the wake
  export ATRIUM_QUEUE_WAIT_POLL_S=60 ATRIUM_QUEUE_WAIT_HOLD_S=60 ATRIUM_QUEUE_LISTEN_LIFETIME_S=60
  set_reply '200 hold' '{"answeredWaiting":0,"items":[]}'
  start_hook listener
  await_requests 1
  set_reply 200 '{"answeredWaiting":1}'
  await_exit "${BG_PID}"
  [[ "${AWAITED_STATUS}" == 2 && "$(cat "${BATS_TEST_TMPDIR}/listener.err")" == "$(expected_wake 1)" && "$(held_ends)" == reply &&
  "$(request_count)" == 1 ]] || {
    echo "status=${AWAITED_STATUS} ends=$(held_ends) requests=$(request_count) $(cat "${BATS_TEST_TMPDIR}/listener.err")"
    return 1
  }
}

@test "the listener asks again with no pause after each whole empty hold, and no hold is longer than its lifetime leaves" {
  start_stub
  # a pause of one poll would leave room for one ask; the lifetime is no whole number of holds
  export ATRIUM_QUEUE_WAIT_POLL_S=60 ATRIUM_QUEUE_WAIT_HOLD_S=2 ATRIUM_QUEUE_LISTEN_LIFETIME_S=7
  set_reply '200 hold' '{"answeredWaiting":0,"items":[]}'
  start_hook listener
  await_exit "${BG_PID}"
  local is_kept
  # whole seconds on the listener's side → a second of play
  is_kept="$(jq -s '.[0].at as $start | length >= 3
    and all(.[]; (.path | capture("holdS=(?<s>[0-9]+)$").s | tonumber) as $hold | $hold <= 2 and .at - $start + $hold <= 8)' \
    "${BATS_TEST_TMPDIR}/requests.log")"
  [[ "${AWAITED_STATUS}" == 2 && "$(cat "${BATS_TEST_TMPDIR}/listener.err")" == "$(expected_rearm)" && "${is_kept}" == true ]] || {
    echo "status=${AWAITED_STATUS} $(cat "${BATS_TEST_TMPDIR}/listener.err")"
    jq -c '[.at, .path]' "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "a monitor that answers the listener's wish for a hold at once with nothing is asked once per poll" {
  start_stub
  # a poll longer than a late answer → an ask that skips the pause comes before the poll is over
  export ATRIUM_QUEUE_WAIT_POLL_S=3
  start_hook paced
  await_requests 2
  local is_paced
  # from ask to ask → a late answer only widens the gap
  is_paced="$(jq -s --argjson poll "${ATRIUM_QUEUE_WAIT_POLL_S}" '.[1].at - .[0].at >= $poll' "${BATS_TEST_TMPDIR}/requests.log")"
  [[ "${is_paced}" == true && ! -s "${BATS_TEST_TMPDIR}/paced.err" ]] || {
    echo "asks at $(jq -sc 'map(.at)' "${BATS_TEST_TMPDIR}/requests.log") err=$(cat "${BATS_TEST_TMPDIR}/paced.err")"
    return 1
  }
}

@test "a signal and the end of the owning Claude process each end the listener during a hold, silently and with its ask cut off" {
  start_stub
  export ATRIUM_QUEUE_WAIT_HOLD_S=60 ATRIUM_QUEUE_LISTEN_LIFETIME_S=60
  set_reply '200 hold' '{"answeredWaiting":0,"items":[]}'
  local row asked=0
  for row in signal owner-gone; do
    start_owner
    start_hook "${row}"
    asked=$((asked + 1))
    await_requests "${asked}"
    if [[ "${row}" == signal ]]; then kill -TERM "${BG_PID}"; else kill "${OWNER_PID}"; fi
    await_exit "${BG_PID}"
    poll_until 100 has_cut_asks "${asked}"
    [[ "${AWAITED_STATUS}" == 0 && ! -s "${BATS_TEST_TMPDIR}/${row}.err" && -z "$(lock_record)" ]] && has_cut_asks "${asked}" || {
      echo "row ${row}: status=${AWAITED_STATUS} lock=$(lock_record) $(cat "${BATS_TEST_TMPDIR}/${row}.err" "${BATS_TEST_TMPDIR}/requests.log.held")"
      return 1
    }
  done
}

# <n> → 0 once n held asks ended because their caller left
has_cut_asks() {
  local count
  count="$(jq -s 'map(select(.by == "caller")) | length' "${BATS_TEST_TMPDIR}/requests.log.held" 2>/dev/null)" || return 1
  ((count >= $1))
}

@test "a zero poll seam falls back to the default poll interval, as the wait's does, instead of polling back to back" {
  start_stub
  export ATRIUM_QUEUE_WAIT_POLL_S=0 ATRIUM_QUEUE_LISTEN_LIFETIME_S=2
  run_hook
  [[ "${status}" -eq 2 && "${stderr}" == "$(expected_rearm)" && "$(request_count)" -eq 1 ]] || {
    echo "status=${status} err=${stderr} requests=$(request_count)"
    return 1
  }
}

@test "a TERM ends the listener and its child at once with exit 0, no wake or re-arm, and its lock released" {
  start_stub
  export ATRIUM_QUEUE_WAIT_POLL_S=60
  start_hook listener
  await_requests 1
  local child
  poll_until 100 pgrep -P "${BG_PID}" sleep
  child="$(pgrep -P "${BG_PID}" sleep || true)"
  [[ -n "${child}" ]] || {
    echo "no sleep child under the listener"
    return 1
  }
  local started="${SECONDS}"
  kill -TERM "${BG_PID}"
  await_exit "${BG_PID}"
  [[ "${AWAITED_STATUS}" == 0 && $((SECONDS - started)) -le 2 && ! -s "${BATS_TEST_TMPDIR}/listener.err" ]] || {
    echo "status=${AWAITED_STATUS} after $((SECONDS - started)) s: $(cat "${BATS_TEST_TMPDIR}/listener.err")"
    return 1
  }
  sleep 0.2
  ! kill -0 "${child}" 2>/dev/null && [[ -z "$(lock_record)" ]]
}

@test "the newest listener of a Claude process takes over and the older one ends silently with no wake or re-arm" {
  start_stub
  start_hook older
  local older="${BG_PID}"
  await_requests 1
  start_hook newer
  local newer="${BG_PID}"
  await_exit "${older}"
  [[ "${AWAITED_STATUS}" == 0 && ! -s "${BATS_TEST_TMPDIR}/older.err" && ! -s "${BATS_TEST_TMPDIR}/older.out" ]] || {
    echo "older: status=${AWAITED_STATUS} $(cat "${BATS_TEST_TMPDIR}/older.err")"
    return 1
  }
  [[ "$(lock_record)" == "${newer}|"*"|${CLAUDE_PID}|"*"|listen" ]] || {
    echo "lock=$(lock_record) newer=${newer}"
    return 1
  }
}

@test "a running listener marks its session as listened to by its own Claude process, the mark the turn-end check reads" {
  start_stub
  start_hook listener
  await_requests 1
  local row found
  # <row>:<1 when the mark names the Claude process the check runs for>
  for row in its-own-process:1 another-process:0; do
    if [[ "${row%%:*}" == another-process ]]; then start_owner; fi
    found=0
    # shellcheck source-path=SCRIPTDIR source=../../scripts/lib/queue-session.sh
    if (source "${GA}/scripts/lib/queue-session.sh" && queue_is_listener_started "${SESSION_ID}"); then found=1; fi
    [[ "${found}" == "${row##*:}" ]] || {
      echo "row ${row}: found=${found} for CLAUDE_PID ${CLAUDE_PID}"
      return 1
    }
  done
}

@test "a session-run wait takes over from a listener, which ends without a wake, and a listener meeting a running wait ends at once" {
  start_stub
  export ATRIUM_QUEUE_WAIT_BOUND_S=30
  start_hook listener
  local listener="${BG_PID}"
  await_requests 1
  CLAUDE_CODE_SESSION_ID="${SESSION_ID}" "${CLI}" wait >"${BATS_TEST_TMPDIR}/wait.out" 2>"${BATS_TEST_TMPDIR}/wait.err" 3>&- &
  local waiter=$!
  BG_PIDS="${BG_PIDS:-} ${waiter}"
  await_exit "${listener}"
  [[ "${AWAITED_STATUS}" == 0 && ! -s "${BATS_TEST_TMPDIR}/listener.err" ]] || {
    echo "listener: status=${AWAITED_STATUS} $(cat "${BATS_TEST_TMPDIR}/listener.err")"
    return 1
  }
  [[ "$(lock_record)" == "${waiter}|"* && "$(lock_record)" != *"|listen" ]] || {
    echo "lock=$(lock_record) waiter=${waiter}"
    return 1
  }
  local before
  before="$(count_asks)"
  run_hook
  [[ "${status}" -eq 0 && -z "${output}" && "$(lock_record)" == "${waiter}|"* ]] || {
    echo "second listener: status=${status} err=${stderr} lock=$(lock_record)"
    return 1
  }
  [[ "$(count_asks)" == "${before}" ]] && ((before > 0))
}

@test "the same answered set is announced twice per Claude process, twice more after each of three nudge-interval passes, then only by the lifetime-end re-arm until it changes or a claim starts it over" {
  start_stub
  set_reply 200 '{"answeredWaiting":2,"answeredItemIds":[4101,4107]}'
  local row before polls expected nudge_min
  # shellcheck source-path=SCRIPTDIR source=../../scripts/lib/queue-session.sh
  nudge_min="$(source "${GA}/scripts/lib/queue-session.sh" && printf '%s\n' "${QUEUE_NUDGE_INTERVAL_MIN}")"
  # <row>:<1 when the wake waits for the lifetime end> — at the first poll, else a further ask, then only the re-arm
  for row in first:0 second:0 capped:1 still-capped:1 \
    interval-1:0 interval-1-second:0 interval-1-capped:1 interval-2:0 interval-2-second:0 interval-3:0 \
    interval-3-second:0 interval-4-resets-spent:1 \
    claimed:0 claimed-second:0 claimed-interval-1:0 claimed-interval-1-second:0 claimed-interval-2:0 \
    claimed-interval-2-second:0 claimed-interval-3:0 claimed-interval-3-second:0 claimed-interval-4-resets-spent:1 \
    changed-set-same-count:0 changed-set-second:0 changed-set-capped:1 changed-set-interval-1:0 \
    changed-count:0 another-process:0; do
    case "${row%%:*}" in
      # the last announce a minute past the nudge interval (scripts/lib/queue-session.sh → QUEUE_NUDGE_INTERVAL_MIN)
      *interval-[0-9] | *interval-[0-9]-resets-spent) perl -e 'my $t = time - (shift() + 1) * 60; utime $t, $t, @ARGV or exit 1' \
        "${nudge_min}" "${GA_ROOT}/data/queue/awaiting/${SESSION_ID}/.announced" ;;
      # the pending pull claims one item, then a pull that claims nothing ends it
      claimed)
        set_nth_reply "$(($(request_count) + 1))" 200 \
          '{"items":[{"id":{"item":"4107","msg":"5b0e7c2d-9a41-4c3e-8f6d-2e7a1b9c0d34"}}]}'
        set_nth_reply "$(($(request_count) + 2))" 200 '{"items":[]}'
        CLAUDE_CODE_SESSION_ID="${SESSION_ID}" run "${CLI}" pending
        [[ "${status}" -eq 0 && "${output}" == *"item 4107"* ]] || {
          echo "row ${row} claim: status=${status} out=${output}"
          return 1
        }
        ;;
      # one answer claimed through another path while another arrives → the count alone stays 2
      changed-set-same-count) set_reply 200 '{"answeredWaiting":2,"answeredItemIds":[4107,4112]}' ;;
      changed-count) set_reply 200 '{"answeredWaiting":4,"answeredItemIds":[4107,4112,4113,4120]}' ;;
      another-process) start_owner ;;
      *) ;;
    esac
    before="$(request_count)"
    if ((${row##*:} == 1)); then
      start_hook capped
      # a further ask → the read before it woke nobody, however late each answer comes
      await_requests "$((before + 2))" || {
        echo "row ${row}: no further ask after the first read"
        return 1
      }
      kill -TERM "${BG_PID}"
      await_exit "${BG_PID}"
      # a short lifetime for the re-arm alone → in any other run its wake could pass for the announcement
      ATRIUM_QUEUE_LISTEN_LIFETIME_S=3 run_hook
    else
      run_hook
    fi
    polls=$(($(request_count) - before))
    expected="$(expected_wake "$(tail -n +2 "${BATS_TEST_TMPDIR}/reply" | jq -r '.answeredWaiting')")"
    [[ "${status}" -eq 2 && "${stderr}" == "${expected}" ]] && ((${row##*:} == 1 || polls == 1)) || {
      echo "row ${row}: status=${status} after ${polls} poll(s) err=${stderr}"
      return 1
    }
  done
}

@test "a claim or a count read back at zero restarts the bound, so each new lone answer wakes the session again" {
  start_stub
  export ATRIUM_QUEUE_LISTEN_LIFETIME_S=2
  local row round wake
  for row in claim read-zero; do
    for round in 1 2 3; do
      set_reply 200 '{"answeredWaiting":1,"items":[]}'
      for wake in first re-announce; do
        run_hook
        [[ "${status}" -eq 2 && "${stderr}" == "$(expected_wake 1)" ]] || {
          echo "row ${row} round ${round} ${wake}: status=${status} err=${stderr}"
          return 1
        }
      done
      if [[ "${row}" == claim ]]; then
        set_nth_reply "$(($(request_count) + 1))" 200 \
          '{"items":[{"id":{"item":"4107","msg":"5b0e7c2d-9a41-4c3e-8f6d-2e7a1b9c0d34"}}]}'
        CLAUDE_CODE_SESSION_ID="${SESSION_ID}" run "${CLI}" pending
        [[ "${status}" -eq 0 && "${output}" == *"item 4107"* ]] || {
          echo "row ${row} round ${round} claim: status=${status} out=${output}"
          return 1
        }
      else
        set_reply 200 '{"answeredWaiting":0,"items":[]}'
        run_hook
        [[ "${status}" -eq 2 && "${stderr}" == "$(expected_rearm)" ]] || {
          echo "row ${row} round ${round} read-zero: status=${status} err=${stderr}"
          return 1
        }
      fi
    done
  done
}

@test "a refusing or garbled monitor ends the listener with exit 0, one stderr line and no re-arm" {
  local row
  export ATRIUM_QUEUE_LISTEN_GRACE_S=0
  start_stub
  for row in refusing:409 unknown:404 garbled:200; do
    set_reply "${row##*:}" '{"error":"session_not_live"}'
    run_hook
    [[ "${status}" -eq 0 && -z "${output}" && "$(wc -l <<<"${stderr}")" -eq 1 && "${stderr}" == "atrium-queue: "* &&
    "${stderr}" != *"${WAKE_LEAD}"* && -z "$(lock_record)" ]] || {
      echo "row ${row}: status=${status} out=${output} err=${stderr}"
      return 1
    }
  done
}

@test "an unreachable or failing monitor never ends the listener: it polls on and its lifetime end still re-arms" {
  local row
  # a monitor never read once → no count to carry, so the re-arm says nothing arrived
  # 3 s spans a failed poll, a backed-off retry and the lifetime end
  export ATRIUM_QUEUE_LISTEN_LIFETIME_S=3
  for row in unreachable:- failing:500 failing:503; do
    if [[ "${row%%:*}" == unreachable ]]; then
      export ATRIUM_MONITOR_PORT=9
    else
      [[ -n "${STUB_PID:-}" ]] || start_stub
      set_reply "${row##*:}" '{"error":"internal"}'
    fi
    run_hook
    [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == "$(expected_rearm)" && -z "$(lock_record)" ]] || {
      echo "row ${row}: status=${status} out=${output} err=${stderr} lock=$(lock_record)"
      return 1
    }
  done
}

@test "a count read before the monitor fails carries into the lifetime-end re-arm, which names it with its announce bound spent" {
  start_stub
  local item='{"answeredWaiting":1,"answeredItemIds":[4101]}' wake before ended=0
  set_reply 200 "${item}"
  # announced twice → the set's announce bound is spent, so reading it again wakes nobody
  for wake in first re-announce; do
    run_hook
    [[ "${status}" -eq 2 && "${stderr}" == "$(expected_wake 1)" ]] || {
      echo "${wake}: status=${status} err=${stderr}"
      return 1
    }
  done
  # the set read once more, then only 5xx replies until the lifetime end
  before="$(request_count)"
  set_nth_reply "$((before + 1))" 200 "${item}"
  set_reply 503 '{"error":"unavailable"}'
  # a lifetime with room for the failing ask behind an answer seconds late → the wait for that ask decides, not the clock
  ATRIUM_QUEUE_LISTEN_LIFETIME_S=12 start_hook carried
  await_requests "$((before + 2))"
  # no limit on the wait for the lifetime end, as in run_hook
  wait "${BG_PID}" || ended=$?
  [[ "${ended}" == 2 && "$(cat "${BATS_TEST_TMPDIR}/carried.err")" == "$(expected_wake 1)" ]] || {
    echo "status=${ended} err=$(cat "${BATS_TEST_TMPDIR}/carried.err")"
    return 1
  }
}

@test "an answered count read once a failing monitor recovers still wakes the session" {
  start_stub
  set_nth_reply 1 500 '{"error":"internal"}'
  set_nth_reply 2 503 '{"error":"unavailable"}'
  set_reply 200 '{"answeredWaiting":1}'
  run_hook
  [[ "${status}" -eq 2 && "${stderr}" == "$(expected_wake 1)" && "$(request_count)" -eq 3 ]] || {
    echo "status=${status} err=${stderr} requests=$(request_count)"
    return 1
  }
}

@test "a refusal right after the start, before the session is registered, is retried and a later count still wakes" {
  start_stub
  set_nth_reply 1 404 '{"error":"unknown_session"}'
  set_nth_reply 2 409 '{"error":"session_not_live"}'
  set_reply 200 '{"answeredWaiting":1}'
  run_hook
  [[ "${status}" -eq 2 && "${stderr}" == "$(expected_wake 1)" && "$(request_count)" -eq 3 ]] || {
    echo "status=${status} err=${stderr} requests=$(request_count)"
    return 1
  }
}

@test "the wake line reaches stderr whole with exit 2 when an interrupt lands on the write" {
  start_stub
  set_reply 200 '{"answeredWaiting":5}'
  start_payload >"${BATS_TEST_TMPDIR}/payload"
  # /bin first → the CLI the hook execs runs under the same stock bash as the hook, where an interrupted write fails
  run_forced_hook "${HOOK}" "${BATS_TEST_TMPDIR}/payload" "GA_ROOT=${GA_ROOT}" "CLAUDE_PID=${CLAUDE_PID}" \
    "CLAUDE_CODE_ENTRYPOINT=cli" "ATRIUM_MONITOR_PORT=${ATRIUM_MONITOR_PORT}" "PATH=/bin:${PATH}"
  assert_forced_block "$(expected_wake 5)" ""
  [[ "${output}" != *"write error"* ]]
}

@test "the wake counts peer relays and monitor notices apart, never as owner answers or messages" {
  start_stub
  local row label reply want fetch="fetch them with: ${GA_ROOT}/scripts/atrium-queue.sh pending"
  for row in "relays alone|{\"answeredWaiting\":2,\"relayWaiting\":2}|2 peer relay(s) wait for this session — a peer session's information, never the owner's — ${fetch}" \
    "a notice alone|{\"answeredWaiting\":1,\"noticeWaiting\":1}|0 owner queue answer(s) or message(s), 1 monitor notice(s) wait for this session — ${fetch}" \
    "all three|{\"answeredWaiting\":5,\"relayWaiting\":1,\"noticeWaiting\":2}|2 owner queue answer(s) or message(s), 2 monitor notice(s) and 1 peer relay(s) wait for this session — ${fetch}"; do
    IFS='|' read -r label reply want <<<"${row}"
    set_reply 200 "${reply}"
    run_hook
    [[ "${status}" -eq 2 && "${stderr}" == "${WAKE_LEAD} ${want}" ]] || {
      echo "row ${label}: status=${status} err=${stderr}"
      return 1
    }
  done
}
