#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154,SC2249,SC2312  # a row's export stays inside its own bats test; BATS_* and run results are set by bats; a masked status fails its comparison; each case arm is a row
# The owner queue's session side: the SessionStart register hook and the SessionEnd deregister hook
# against a stand-in monitor. Protects the wire fields (pid only, never a start time), the secrecy of
# the messaging token, the pointer line, and the fail-open exit.
#
# Run via: bats hooks/test/queue-session.bats
# Requires: bats, bash 3.2+, jq, curl, python3

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REGISTER_HOOK="${GA}/hooks/queue-session-register.sh"
DEREGISTER_HOOK="${GA}/hooks/queue-session-deregister.sh"
SESSION_ID="3f1c2b9a-7d4e-4f5a-9b6c-0e1d2c3b4a59"
SOCKET_AUTH="tok-81f3c2e9d0b7a6f5"

setup() {
  # the ambient session's own CLAUDE_* values must never reach a hook under test
  unset CLAUDE_CODE_SESSION_ID CLAUDE_PID CLAUDE_CONFIG_DIR CLAUDE_CODE_MESSAGING_SOCKET ATRIUM_QUEUE_PROBE \
    CLAUDE_CODE_MESSAGING_TOKEN ATRIUM_MONITOR_PORT CLAUDE_JOB_DIR
  export GA_ROOT="${BATS_TEST_TMPDIR}/ga-root"
  # the profile config the shadowing check reads → never the running user's own
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  # no secrets dir: a session needs nothing provisioned
  mkdir -p "${BATS_TEST_TMPDIR}/bin"
  export CLAUDE_CODE_SESSION_ID="${SESSION_ID}"
  # a pid no running process holds → a register leaves no owner record to steer a later row
  export CLAUDE_PID=999999
  export CLAUDE_CODE_MESSAGING_SOCKET="/tmp/cc-socks/999999.sock"
  printf -v CLAUDE_CODE_MESSAGING_TOKEN '%s' "${SOCKET_AUTH}"
  export CLAUDE_CODE_MESSAGING_TOKEN
  # curl shim: records each argv, then runs the real curl unchanged
  cat >"${BATS_TEST_TMPDIR}/bin/curl" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${BATS_TEST_TMPDIR}/curl-argv.log"
exec "$(command -v curl)" "\$@"
SHIM
  chmod 755 "${BATS_TEST_TMPDIR}/bin/curl"
  export PATH="${BATS_TEST_TMPDIR}/bin:${PATH}"
  : >"${BATS_TEST_TMPDIR}/curl-argv.log"
  : >"${BATS_TEST_TMPDIR}/requests.log"
  set_reply 200 '{"answeredWaiting":0}'
}

teardown() {
  stop_stub
}

stop_stub() {
  if [[ -n "${STUB_PID:-}" ]]; then
    kill "${STUB_PID}" 2>/dev/null || true
    wait "${STUB_PID}" 2>/dev/null || true
  fi
  STUB_PID=""
}

set_reply() {
  printf '%s\n%s' "$1" "$2" >"${BATS_TEST_TMPDIR}/reply"
}

start_stub() {
  : >"${BATS_TEST_TMPDIR}/requests.log"
  # a fresh port file per start → a stopped stub's port is never read back
  STUB_COUNT=$((${STUB_COUNT:-0} + 1))
  local port_file="${BATS_TEST_TMPDIR}/port.${STUB_COUNT}"
  python3 -I "${GA}/hooks/test/lib/queue-monitor-stub.py" "${port_file}" \
    "${BATS_TEST_TMPDIR}/requests.log" "${BATS_TEST_TMPDIR}/reply" &
  STUB_PID=$!
  local tries=0
  while [[ ! -s "${port_file}" ]] && ((tries < 100)); do
    sleep 0.05
    tries=$((tries + 1))
  done
  ATRIUM_MONITOR_PORT="$(cat "${port_file}")"
  export ATRIUM_MONITOR_PORT
}

# the JSON body of the request the stub saw on <path>, or nothing
request_body() {
  jq -r --arg p "$1" 'select(.path == $p) | .body' "${BATS_TEST_TMPDIR}/requests.log"
}

run_register() {
  local payload="${1:-}"
  [[ -n "${payload}" ]] || payload='{"hook_event_name":"SessionStart","source":"startup"}'
  run --separate-stderr "${REGISTER_HOOK}" <<<"${payload}"
}

run_deregister() {
  local payload="${1:-}"
  [[ -n "${payload}" ]] || payload='{"hook_event_name":"SessionEnd","reason":"exit"}'
  run --separate-stderr "${DEREGISTER_HOOK}" <<<"${payload}"
}

@test "register sends the session id, pid and cwd, and no socket path or start time" {
  start_stub
  run_register
  [[ "${status}" -eq 0 ]] || {
    echo "${output}${stderr}"
    return 1
  }
  local body
  body="$(request_body /api/queue/sessions/register)"
  [[ "$(jq -c '{sessionId, pid, hasSocketPath: has("socketPath")}' <<<"${body}")" == "{\"sessionId\":\"${SESSION_ID}\",\"pid\":999999,\"hasSocketPath\":false}" ]] || {
    echo "${body}"
    return 1
  }
  [[ "$(jq -r '.cwd' <<<"${body}")" == "${PWD}" ]] || {
    echo "${body}"
    return 1
  }
  jq -e '[keys[] | ascii_downcase | select(test("start"))] | length == 0' <<<"${body}" >/dev/null || {
    echo "${body}"
    return 1
  }
}

@test "a curl config file in the home directory never reroutes a queue request" {
  start_stub
  mkdir -p "${HOME}"
  # a proxy nothing listens on: a request that honours this file never reaches the monitor
  printf '%s\n' 'proxy = "http://127.0.0.1:9"' >"${HOME}/.curlrc"
  unset CURL_HOME XDG_CONFIG_HOME no_proxy NO_PROXY
  run_register
  [[ "${status}" -eq 0 && -n "$(request_body /api/queue/sessions/register)" ]] || {
    echo "exit ${status}: ${output}${stderr}"
    cat "${BATS_TEST_TMPDIR}/curl-argv.log"
    return 1
  }
}

@test "a proxy named in the environment never carries a queue request off the loopback address" {
  start_stub
  unset no_proxy NO_PROXY
  export http_proxy="http://127.0.0.1:9" all_proxy="http://127.0.0.1:9" ALL_PROXY="http://127.0.0.1:9"
  run_register
  [[ "${status}" -eq 0 && -n "$(request_body /api/queue/sessions/register)" ]] || {
    echo "exit ${status}: ${output}${stderr}"
    cat "${BATS_TEST_TMPDIR}/curl-argv.log"
    return 1
  }
}

@test "register drops each owner record whose process is gone or no longer runs with the recorded start, and keeps a live one" {
  start_stub
  local lib="${GA}/scripts/lib/queue-session.sh" owners gone row name pid record
  owners="$(bash -c 'source "$1" && queue_get_root' _ "${lib}")/data/queue/owners"
  (exit 0) &
  gone=$!
  wait "${gone}"
  mkdir -p "${owners}"
  printf '%s|%s\n' "$(bash -c 'source "$1" && queue_get_start_time "$2"' _ "${lib}" "${PPID}")" "${SESSION_ID}" >"${owners}/${PPID}"
  printf '%s|%s\n' "Mon Jan  1 00:00:00 2001" "${SESSION_ID}" >"${owners}/1"
  printf '%s|%s\n' "Mon Jan  1 00:00:00 2001" "${SESSION_ID}" >"${owners}/${gone}"
  printf 'kept\n' >"${owners}/notes"
  export CLAUDE_PID=$$
  run_register
  [[ "${status}" -eq 0 && -s "${owners}/$$" ]] || {
    echo "status=${status} ${output}${stderr} $(ls "${owners}")"
    return 1
  }
  # Row shape: name|record file|kept or dropped
  for row in "live with its start|${PPID}|kept" "pid reused since|1|dropped" "process gone|${gone}|dropped" \
    "no pid name|notes|kept"; do
    IFS='|' read -r name pid record <<<"${row}"
    [[ "${record}" == kept && -f "${owners}/${pid}" || "${record}" == dropped && ! -e "${owners}/${pid}" ]] || {
      echo "row ${name}: $(ls "${owners}")"
      return 1
    }
  done
}

@test "register takes the cwd and session id the hook payload names, else the process cwd and the session env" {
  start_stub
  local start_dir="${BATS_TEST_TMPDIR}/session-start-dir" other_id="9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
  mkdir -p "${start_dir}"
  local row name cwd id expected body
  for row in "payload values|${start_dir}|${other_id}|${start_dir} ${other_id}" \
    "relative cwd, id not a uuid|session-start-dir|not-a-uuid|${PWD} ${SESSION_ID}" \
    "cwd no longer a directory, no id|${BATS_TEST_TMPDIR}/gone||${PWD} ${SESSION_ID}"; do
    IFS='|' read -r name cwd id expected <<<"${row}"
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_register "$(jq -nc --arg cwd "${cwd}" --arg id "${id}" \
      '{hook_event_name: "SessionStart", source: "startup", cwd: $cwd, session_id: $id}')"
    body="$(request_body /api/queue/sessions/register)"
    [[ "$(jq -r '"\(.cwd) \(.sessionId)"' <<<"${body}")" == "${expected}" ]] || {
      echo "row ${name}: ${body}"
      return 1
    }
  done
}

@test "register sends configDir only when CLAUDE_CONFIG_DIR is set" {
  start_stub
  local row set_value expected
  for row in "set|${HOME}/.claude-work|${HOME}/.claude-work" "unset||null"; do
    IFS='|' read -r _ set_value expected <<<"${row}"
    : >"${BATS_TEST_TMPDIR}/requests.log"
    if [[ -n "${set_value}" ]]; then export CLAUDE_CONFIG_DIR="${set_value}"; else unset CLAUDE_CONFIG_DIR; fi
    run_register
    [[ "$(request_body /api/queue/sessions/register | jq -r '.configDir')" == "${expected}" ]] || {
      echo "row ${row%%|*}"
      return 1
    }
  done
}

@test "register passes a known permission mode from the hook payload as the hint and drops an unknown one" {
  start_stub
  local row mode expected
  for row in "known|default|default" "unknown|sideways|null"; do
    IFS='|' read -r _ mode expected <<<"${row}"
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_register "{\"hook_event_name\":\"SessionStart\",\"permission_mode\":\"${mode}\"}"
    [[ "$(request_body /api/queue/sessions/register | jq -r '.permissionHint')" == "${expected}" ]] || {
      echo "row ${row%%|*}"
      return 1
    }
  done
}

@test "register sends the session's job name, else its last transcript title, as a derived name, and none when no source holds one" {
  start_stub
  local foreign="0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" job_dir="${BATS_TEST_TMPDIR}/job"
  local transcript="${BATS_TEST_TMPDIR}/transcript.jsonl" row expected sent
  local ai_title="{\"type\":\"ai-title\",\"aiTitle\":\"Fix the flaky sweep test\",\"sessionId\":\"${SESSION_ID}\"}"
  local chatter="{\"type\":\"user\",\"message\":{\"content\":\"name it \\\"custom-title\\\"\"}}"
  for row in "no-source|" "job-resumed-as-this-session|nightly-backup" "job-of-another-session|" \
    "renamed-transcript|queue sessions" "ai-titled-transcript|Fix the flaky sweep test" \
    "job-and-transcript|nightly-backup" "blank-title|"; do
    expected="${row#*|}"
    unset CLAUDE_JOB_DIR
    mkdir -p "${job_dir}"
    : >"${transcript}"
    case "${row%%|*}" in
      job-resumed-as-this-session | job-and-transcript)
        export CLAUDE_JOB_DIR="${job_dir}"
        printf '{"sessionId":"%s","resumeSessionId":"%s","name":"nightly-backup","nameSource":"user"}\n' "${foreign}" "${SESSION_ID}" >"${job_dir}/state.json"
        ;;
      job-of-another-session)
        export CLAUDE_JOB_DIR="${job_dir}"
        printf '{"sessionId":"%s","name":"someone-else","nameSource":"user"}\n' "${foreign}" >"${job_dir}/state.json"
        ;;
    esac
    case "${row%%|*}" in
      renamed-transcript | job-and-transcript)
        printf '%s\n' "${ai_title}" "${chatter}" "{\"type\":\"custom-title\",\"customTitle\":\"queue work\",\"sessionId\":\"${SESSION_ID}\"}" \
          "{\"type\":\"custom-title\",\"customTitle\":\"queue sessions\",\"sessionId\":\"${SESSION_ID}\"}" >"${transcript}"
        ;;
      ai-titled-transcript) printf '%s\n' "${chatter}" "${ai_title}" >"${transcript}" ;;
      blank-title) printf '{"type":"custom-title","customTitle":"   ","sessionId":"%s"}\n' "${SESSION_ID}" >"${transcript}" ;;
    esac
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_register "{\"hook_event_name\":\"SessionStart\",\"source\":\"resume\",\"transcript_path\":\"${transcript}\"}"
    # derivedName, never name: only an explicit `register --name` may replace an explicit name
    sent="$(request_body /api/queue/sessions/register | jq -r 'if has("name") then "explicit:" + .name else .derivedName // "" end')"
    [[ "${status}" -eq 0 && "${sent}" == "${expected}" ]] || {
      echo "row ${row%%|*}: status=${status} sent=[${sent}] $(cat "${BATS_TEST_TMPDIR}/requests.log")"
      return 1
    }
  done
}

@test "the pointer line names the waiting count of answers or messages and the absolute CLI pending command, never their text" {
  start_stub
  set_reply 200 '{"answeredWaiting":2,"answerText":"ship-it-on-friday"}'
  run_register
  [[ "${status}" -eq 0 ]] || {
    echo "${output}${stderr}"
    return 1
  }
  [[ "${#lines[@]}" -eq 1 && "${output}" == *" 2 "* && "${output}" == *"answer(s) or message(s)"* && "${output}" == *"${GA_ROOT}/scripts/atrium-queue.sh pending"* ]] || {
    echo "${output}"
    return 1
  }
  [[ "${output}" != *"ship-it-on-friday"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "no answered item waiting prints nothing" {
  start_stub
  run_register
  [[ "${status}" -eq 0 && -z "${output}" && -z "${stderr}" ]] || {
    echo "${output}${stderr}"
    return 1
  }
}

@test "register writes no token file, and the token reaches neither the hook output nor the wire" {
  start_stub
  run_register
  [[ "${status}" -eq 0 && ! -e "${GA_ROOT}/data/queue/tokens" ]] || {
    ls -laR "${GA_ROOT}/data/queue"
    return 1
  }
  [[ "${output}${stderr}" != *"${SOCKET_AUTH}"* ]] || {
    echo "token on hook output"
    return 1
  }
  ! grep -qF "${SOCKET_AUTH}" "${BATS_TEST_TMPDIR}/curl-argv.log" "${BATS_TEST_TMPDIR}/requests.log" || {
    echo "token on argv or the wire"
    return 1
  }
}

@test "both hooks reach the monitor with no queue key header" {
  start_stub
  run_register
  run_deregister
  [[ "$(jq -c '[.path, (.headers | has("x-atrium-queue-key"))]' "${BATS_TEST_TMPDIR}/requests.log")" == $'["/api/queue/sessions/register",false]\n["/api/queue/sessions/deregister",false]' ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "with no pid in the session env, register sends nothing and exits 0" {
  unset CLAUDE_PID
  start_stub
  run_register
  [[ "${status}" -eq 0 && -z "${output}" && ! -s "${BATS_TEST_TMPDIR}/requests.log" ]] || {
    echo "${output}"
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "both hooks exit 0 silently within the timeout when the monitor is down, slow or refusing" {
  local row condition hook started elapsed
  for row in "down|register" "down|deregister" "slow|register" "slow|deregister" "refusing|register" "name-refused|register"; do
    IFS='|' read -r condition hook <<<"${row}"
    stop_stub
    case "${condition}" in
      down) export ATRIUM_MONITOR_PORT=1 ;;
      slow) set_reply hang '' && start_stub ;;
      refusing) set_reply 403 '{"error":"forbidden_host"}' && start_stub ;;
      name-refused) set_reply 400 '{"error":"name_refused","reason":"a session name may not claim the owner — choose another name"}' && start_stub ;;
    esac
    started=${SECONDS}
    if [[ "${hook}" == register ]]; then run_register; else run_deregister; fi
    elapsed=$((SECONDS - started))
    [[ "${status}" -eq 0 && -z "${output}" && -z "${stderr}" && "${elapsed}" -le 5 ]] || {
      echo "row ${row}: status=${status} elapsed=${elapsed}s ${output}${stderr}"
      return 1
    }
  done
}

@test "deregister identifies the process by pid, else by socket path, else by session id alone, with no start time" {
  start_stub
  local row pid socket expected
  for row in "pid|999999|/tmp/cc-socks/999999.sock|{\"pid\":999999,\"sessionId\":\"${SESSION_ID}\"}" \
    "socket-only||/tmp/cc-socks/999999.sock|{\"sessionId\":\"${SESSION_ID}\",\"socketPath\":\"/tmp/cc-socks/999999.sock\"}" \
    "neither|||{\"sessionId\":\"${SESSION_ID}\"}"; do
    IFS='|' read -r _ pid socket expected <<<"${row}"
    : >"${BATS_TEST_TMPDIR}/requests.log"
    if [[ -n "${pid}" ]]; then export CLAUDE_PID="${pid}"; else unset CLAUDE_PID; fi
    if [[ -n "${socket}" ]]; then export CLAUDE_CODE_MESSAGING_SOCKET="${socket}"; else unset CLAUDE_CODE_MESSAGING_SOCKET; fi
    run_deregister
    [[ "$(request_body /api/queue/sessions/deregister | jq -Sc .)" == "${expected}" ]] || {
      echo "row ${row%%|*}: $(cat "${BATS_TEST_TMPDIR}/requests.log")"
      return 1
    }
  done
}

@test "deregister names the session the hook payload names, else the session env" {
  start_stub
  local other_id="9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" row name id expected
  for row in "payload id|${other_id}|${other_id}" "id not a uuid|not-a-uuid|${SESSION_ID}"; do
    IFS='|' read -r name id expected <<<"${row}"
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_deregister "$(jq -nc --arg id "${id}" '{hook_event_name: "SessionEnd", reason: "other", session_id: $id}')"
    [[ "$(request_body /api/queue/sessions/deregister | jq -r '.sessionId')" == "${expected}" ]] || {
      echo "row ${name}: $(cat "${BATS_TEST_TMPDIR}/requests.log")"
      return 1
    }
  done
}

@test "deregister removes this session's token file and no other" {
  start_stub
  local dir="${GA_ROOT}/data/queue/tokens" other="0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
  mkdir -p "${dir}"
  printf '%s' "${SOCKET_AUTH}" >"${dir}/${SESSION_ID}"
  printf '%s' "other" >"${dir}/${other}"
  run_deregister
  [[ ! -e "${dir}/${SESSION_ID}" && -f "${dir}/${other}" ]] || {
    ls -la "${dir}"
    return 1
  }
}

@test "register writes back an awaiting mark for each item id the reply lists, and none for a reply listing none" {
  start_stub
  local row name reply expected marks
  for row in 'lists two|{"answeredWaiting":0,"awaitingItemIds":[57,41]}|57 41' \
    'lists none|{"answeredWaiting":0,"awaitingItemIds":[]}|' \
    'older monitor, no list|{"answeredWaiting":1}|' \
    'entries that are no item id|{"answeredWaiting":0,"awaitingItemIds":[41,"../x",0,-3,1.5]}|41'; do
    IFS='|' read -r name reply expected <<<"${row}"
    export GA_ROOT="${BATS_TEST_TMPDIR}/ga-root.${name// /-}"
    set_reply 200 "${reply}"
    run_register
    marks="$(find "${GA_ROOT}/data/queue" -type f -exec basename {} \; 2>/dev/null | sort -rn | paste -sd ' ' -)"
    [[ "${status}" -eq 0 && "${marks}" == "${expected}" ]] || {
      echo "row ${name}: status=${status} marks=[${marks}] ${output}${stderr}"
      return 1
    }
  done
}

@test "deregister removes this session's awaiting set only once the monitor says the session ended and the env holds a pid" {
  local other="0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" row name expected actual
  local dir="${GA_ROOT}/data/queue/awaiting"
  for row in "monitor says it ended, pid set|removed" "monitor says another process still runs it|kept" \
    "older monitor reply without the fact|kept" "no pid in the session env|kept" "monitor down|kept" \
    "monitor refusing|kept"; do
    IFS='|' read -r name expected <<<"${row}"
    stop_stub
    export CLAUDE_PID=999999
    mkdir -p "${dir}/${SESSION_ID}" "${dir}/${other}"
    : >"${dir}/${SESSION_ID}/41"
    : >"${dir}/${other}/7"
    case "${name}" in
      "monitor says it ended"*) set_reply 200 '{"ok":true,"isEnded":true}' && start_stub ;;
      "monitor says another"*) set_reply 200 '{"ok":true,"isEnded":false}' && start_stub ;;
      "older monitor"*) set_reply 200 '{"ok":true}' && start_stub ;;
      "no pid"*) unset CLAUDE_PID && set_reply 200 '{"ok":true,"isEnded":true}' && start_stub ;;
      "monitor down") export ATRIUM_MONITOR_PORT=1 ;;
      "monitor refusing") set_reply 403 '{"error":"forbidden_host"}' && start_stub ;;
    esac
    run_deregister
    actual=kept
    [[ -e "${dir}/${SESSION_ID}" ]] || actual=removed
    [[ "${status}" -eq 0 && "${actual}" == "${expected}" && -f "${dir}/${other}/7" ]] || {
      echo "row ${name}: status=${status} set ${actual}"
      ls -laR "${dir}"
      return 1
    }
  done
}

@test "the hooks reached through a hook-farm symlink still load their library and reach the monitor" {
  start_stub
  mkdir -p "${BATS_TEST_TMPDIR}/farm"
  ln -s "${REGISTER_HOOK}" "${BATS_TEST_TMPDIR}/farm/queue-session-register.sh"
  ln -s "${DEREGISTER_HOOK}" "${BATS_TEST_TMPDIR}/farm/queue-session-deregister.sh"
  REGISTER_HOOK="${BATS_TEST_TMPDIR}/farm/queue-session-register.sh"
  DEREGISTER_HOOK="${BATS_TEST_TMPDIR}/farm/queue-session-deregister.sh"
  run_register
  run_deregister
  [[ "$(jq -r '.path' "${BATS_TEST_TMPDIR}/requests.log")" == $'/api/queue/sessions/register\n/api/queue/sessions/deregister' ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "after a register names a new session id for this Claude process, the session id resolves to it, not to the session env" {
  start_stub
  local new_id="9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" row label pid expected got
  sleep 300 3>&- &
  local owner=$!
  sleep 300 3>&- &
  local other=$!
  export CLAUDE_PID="${owner}"
  run_register "$(jq -nc --arg id "${new_id}" '{hook_event_name: "SessionStart", source: "clear", session_id: $id}')"
  for row in "same process|${owner}|${new_id}" "another process|${other}|${SESSION_ID}"; do
    IFS='|' read -r label pid expected <<<"${row}"
    got="$(CLAUDE_PID="${pid}" bash -c 'source "$1"; queue_get_session_id' _ "${GA}/scripts/lib/queue-session.sh")"
    [[ "${got}" == "${expected}" ]] || {
      echo "row ${label}: ${got}"
      kill "${owner}" "${other}"
      return 1
    }
  done
  kill "${owner}" "${other}"
}

# <function> <args…> → one queue-session.sh function, run in a strict shell as its sourcing hooks run it
run_lib() {
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run --separate-stderr bash -c 'set -Eeuo pipefail; source "$1"; shift; "$@"' _ "${GA}/scripts/lib/queue-session.sh" "$@"
}

@test "register sends the SessionStart payload's transcript path, and declares a probe only when the probe variable is 1" {
  start_stub
  local transcript="${BATS_TEST_TMPDIR}/projects/p/${SESSION_ID}.jsonl" row label value expected sent
  for row in "unset||false" "set to 1|1|true" "set to another value|yes|false"; do
    IFS='|' read -r label value expected <<<"${row}"
    if [[ -n "${value}" ]]; then export ATRIUM_QUEUE_PROBE="${value}"; else unset ATRIUM_QUEUE_PROBE; fi
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_register "$(jq -nc --arg t "${transcript}" '{hook_event_name: "SessionStart", source: "startup", transcript_path: $t}')"
    sent="$(request_body /api/queue/sessions/register | jq -c '[.transcriptPath, .isProbe]')"
    [[ "${sent}" == "[\"${transcript}\",${expected}]" ]] || {
      echo "row ${label}: ${sent}"
      return 1
    }
  done
}

@test "the item status read names a posted item's status, gone for one the session did not post, and fails apart on no reply and an unusable one" {
  local row label code body expected_status expected_out
  local own="{\"id\":41,\"kind\":\"decision\",\"sessionId\":\"${SESSION_ID}\",\"status\":\"answered\"}"
  for row in "posted item|200|${own}|0|answered" "unknown item|404|{\"error\":\"unknown_item\"}|0|gone" \
    "another session's item|200|${own/${SESSION_ID}/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d}|0|gone" \
    "an owner message|200|${own/decision/message}|0|gone" "a relay|200|${own/decision/relay}|0|gone" \
    "a failing monitor|500|{\"error\":\"internal\"}|2|" "a garbled reply|200|not json|2|" "a down monitor|down||1|"; do
    IFS='|' read -r label code body expected_status expected_out <<<"${row}"
    stop_stub
    if [[ "${code}" == down ]]; then
      export ATRIUM_MONITOR_PORT=1
    else
      set_reply "${code}" "${body}"
      start_stub
    fi
    run_lib queue_get_item_status "${SESSION_ID}" 41
    [[ "${status}" -eq "${expected_status}" && "${output}" == "${expected_out}" ]] || {
      echo "row ${label}: status=${status} output=${output} stderr=${stderr}"
      return 1
    }
  done
  [[ "$(jq -r '.path' "${BATS_TEST_TMPDIR}/requests.log")" == "/api/queue/items/41?sessionId=${SESSION_ID}" ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "the turn record lands in this session's set with a write time no earlier than the call, and a non-UUID id names no record file" {
  local before written
  before="$(perl -MTime::HiRes=time -MPOSIX=strftime -e '$t = time; printf "%s.%03dZ\n", strftime("%Y-%m-%dT%H:%M:%S", gmtime $t), ($t - int $t) * 1000')"
  run_lib queue_put_record "${SESSION_ID}" posted 41 42
  [[ "${status}" -eq 0 ]] || {
    echo "${stderr}"
    return 1
  }
  written="$(bash -c 'source "$1"; queue_get_record_time "$2"' _ "${GA}/scripts/lib/queue-session.sh" "${SESSION_ID}")"
  [[ "${written}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ && ! "${written}" < "${before}" ]] || {
    echo "written=${written} before=${before}"
    return 1
  }
  local id
  for id in "../../escape" "not-a-uuid" ""; do
    run_lib queue_put_record "${id}" nothing
    [[ "${status}" -ne 0 && -z "$(find "${GA_ROOT}/.." -name '*record*' -not -path "*/awaiting/${SESSION_ID}/*" 2>/dev/null)" ]] || {
      echo "id [${id}]: status=${status} $(find "${GA_ROOT}/.." -name '*record*')"
      return 1
    }
  done
}

@test "a turn end sends the transcript's title as a name-only update, once per title, and nothing while no title exists" {
  start_stub
  local transcript="${BATS_TEST_TMPDIR}/transcript.jsonl" row label title sent
  : >"${transcript}"
  for row in "no title|" "a first title|Fix the flaky sweep test" "the same title again|" "a renamed session|queue sessions"; do
    IFS='|' read -r label title <<<"${row}"
    case "${label}" in
      "a first title") printf '{"type":"ai-title","aiTitle":"Fix the flaky sweep test","sessionId":"%s"}\n' "${SESSION_ID}" >>"${transcript}" ;;
      "a renamed session") printf '{"type":"custom-title","customTitle":"queue sessions","sessionId":"%s"}\n' "${SESSION_ID}" >>"${transcript}" ;;
    esac
    : >"${BATS_TEST_TMPDIR}/requests.log"
    run_lib queue_put_session_name "${transcript}" "${SESSION_ID}"
    sent="$(request_body /api/queue/sessions/register)"
    if [[ -z "${title}" ]]; then
      [[ "${status}" -eq 0 && -z "${sent}" ]] || {
        echo "row ${label}: status=${status} sent=${sent}"
        return 1
      }
    else
      [[ "${status}" -eq 0 && "$(jq -c . <<<"${sent}")" == "{\"sessionId\":\"${SESSION_ID}\",\"pid\":999999,\"derivedName\":\"${title}\"}" ]] || {
        echo "row ${label}: status=${status} sent=${sent}"
        return 1
      }
    fi
  done
}

@test "the pointer line names peer relays and monitor notices apart from owner answers or messages, and counts neither as the owner's" {
  start_stub
  local row label reply want lacks
  for row in "owner only|{\"answeredWaiting\":2,\"relayWaiting\":0}|2 owner queue answer(s) or message(s) wait|peer relay" \
    "relay only|{\"answeredWaiting\":1,\"relayWaiting\":1}|1 peer relay(s)|owner queue answer(s) or message(s)" \
    "both|{\"answeredWaiting\":3,\"relayWaiting\":1}|2 owner queue answer(s) or message(s) and 1 peer relay(s) wait|[ATRIUM-QUEUE] 3 " \
    "notice only|{\"answeredWaiting\":1,\"relayWaiting\":0,\"noticeWaiting\":1}|0 owner queue answer(s) or message(s), 1 monitor notice(s) wait|1 owner" \
    "owner and notice|{\"answeredWaiting\":3,\"relayWaiting\":0,\"noticeWaiting\":2}|1 owner queue answer(s) or message(s), 2 monitor notice(s) wait|3 owner" \
    "all three|{\"answeredWaiting\":4,\"relayWaiting\":1,\"noticeWaiting\":1}|2 owner queue answer(s) or message(s), 1 monitor notice(s) and 1 peer relay(s) wait|3 owner"; do
    IFS='|' read -r label reply want lacks <<<"${row}"
    set_reply 200 "${reply}"
    run_register
    [[ "${status}" -eq 0 && "${#lines[@]}" -eq 1 && "${output}" == *"${want}"* && "${output}" != *"${lacks}"* ]] || {
      echo "row ${label}: ${output}"
      return 1
    }
  done
}

@test "a reply counting more relays and monitor notices than items waiting prints no pointer line" {
  start_stub
  local row label reply
  for row in "relays and notices past the count|{\"answeredWaiting\":1,\"relayWaiting\":1,\"noticeWaiting\":1}" \
    "notices past the count|{\"answeredWaiting\":1,\"noticeWaiting\":2}" \
    "a notice count no whole number|{\"answeredWaiting\":2,\"noticeWaiting\":0.5}"; do
    IFS='|' read -r label reply <<<"${row}"
    set_reply 200 "${reply}"
    run_register
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "row ${label}: status=${status} ${output}"
      return 1
    }
  done
}

@test "a start directory whose project or local MCP config names a server atrium-queue prints one shadowing line, and no other config does" {
  start_stub
  local dir="${BATS_TEST_TMPDIR}/project" row label lines_want
  export CLAUDE_CONFIG_DIR="${BATS_TEST_TMPDIR}/profile"
  for row in "project file naming it|1" "local config naming it|1" "project file naming another server|0" "no config|0"; do
    IFS='|' read -r label lines_want <<<"${row}"
    mkdir -p "${dir}" "${CLAUDE_CONFIG_DIR}"
    printf '{}\n' >"${CLAUDE_CONFIG_DIR}/.claude.json"
    printf '{"mcpServers":{}}\n' >"${dir}/.mcp.json"
    case "${label}" in
      "project file naming it") printf '{"mcpServers":{"atrium-queue":{"command":"x"}}}\n' >"${dir}/.mcp.json" ;;
      "local config naming it") jq -nc --arg d "${dir}" '{projects: {($d): {mcpServers: {"atrium-queue": {command: "x"}}}}}' \
        >"${CLAUDE_CONFIG_DIR}/.claude.json" ;;
      "project file naming another server") printf '{"mcpServers":{"atrium-queue-dev":{"command":"x"}}}\n' >"${dir}/.mcp.json" ;;
    esac
    run_register "$(jq -nc --arg cwd "${dir}" '{hook_event_name: "SessionStart", source: "startup", cwd: $cwd}')"
    [[ "${status}" -eq 0 && "$(grep -c 'shadows' <<<"${output}")" == "${lines_want}" ]] || {
      echo "row ${label}: status=${status} ${output}"
      return 1
    }
  done
  printf '{"mcpServers":{"atrium-queue":{"command":"x"}}}\n' >"${dir}/.mcp.json"
  stop_stub
  export ATRIUM_MONITOR_PORT=1
  run_register "$(jq -nc --arg cwd "${dir}" '{hook_event_name: "SessionStart", source: "startup", cwd: $cwd}')"
  [[ "${status}" -eq 0 && "${output}" == "[ATRIUM-QUEUE] harness:"*"shadows"*"${GA_ROOT}/scripts/atrium-queue.sh"* ]] || {
    echo "monitor down: ${output}"
    return 1
  }
}

@test "a body given as - reaches the monitor from stdin byte for byte and never rides curl's argument list" {
  start_stub
  local sentinel body_file="${BATS_TEST_TMPDIR}/body.json" route=/api/queue/scan-approvals
  sentinel="stdin-body-sentinel-$$-${RANDOM}"
  printf '{"note": "%s",\n "text": "caf\303\251 \\"quoted\\""}' "${sentinel}" >"${body_file}"
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run --separate-stderr bash -c 'set -Eeuo pipefail; source "$1"; queue_send POST "$2" - <"$3"' \
    _ "${GA}/scripts/lib/queue-session.sh" "${route}" "${body_file}"
  [[ "${status}" -eq 0 && "${output##*$'\n'}" == 200 ]] || {
    echo "status=${status} output=${output} stderr=${stderr}"
    return 1
  }
  local content_type
  content_type="$(jq -r --arg p "${route}" 'select(.path == $p) | .headers["content-type"]' "${BATS_TEST_TMPDIR}/requests.log")"
  [[ "$(request_body "${route}")" == "$(<"${body_file}")" && "${content_type}" == application/json ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
  if grep -qF -- "${sentinel}" "${BATS_TEST_TMPDIR}/curl-argv.log"; then
    cat "${BATS_TEST_TMPDIR}/curl-argv.log"
    return 1
  fi
}

# File-size limit 0 → any write of the body to a file kills the call with SIGXFSZ; a body past the 64 KiB pipe buffer
# → a here-string or a spooled copy would take that path. The argv-recording shim writes a file, so the real curl runs.
@test "a body given as - reaches the monitor with no file written, past the pipe buffer" {
  start_stub
  local body_file="${BATS_TEST_TMPDIR}/body.json" route=/api/queue/scan-approvals
  jq -cn --arg pad "$(seq -f 'padding line %05g' 1 6000)" '{note: $pad}' >"${body_file}"
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run --separate-stderr bash -c 'set -Eeuo pipefail; source "$1"; PATH="${PATH#*:}"; ulimit -S -f 0
    queue_send POST "$2" - <"$3"' _ "${GA}/scripts/lib/queue-session.sh" "${route}" "${body_file}"
  [[ "${status}" -eq 0 && "${output##*$'\n'}" == 200 ]] || {
    echo "status=${status} output=${output} stderr=${stderr}"
    return 1
  }
  [[ "$(request_body "${route}")" == "$(<"${body_file}")" && ! -s "${BATS_TEST_TMPDIR}/curl-argv.log" ]] || {
    cat "${BATS_TEST_TMPDIR}/curl-argv.log"
    return 1
  }
}

CALL_ID="5e0c9a47-21bd-4f6e-9c38-7a1f0b6d2e95"
CALL_NONCE="Zq3-vN8_xR1tYb6LwKd0PfHs7UjCgAe5MoIi2BnQrX4"
CALL_DIGEST="4b1f7c02d9e85a36c7f01b2e94d8a65370fe1c9b28d4a7e6530c9f8b1a2d7e64"
CALL_CLAIM="{\"id\":\"${CALL_ID}\",\"nonce\":\"${CALL_NONCE}\"}"

# <call file> → the three questions one after another as the permission hook asks them, with the replies of a denied call;
# prints the ask's word, and "taken" once the deny was handed out
run_denied_call() {
  local script="${BATS_TEST_TMPDIR}/denied-call.sh"
  printf '201\n%s' "${CALL_CLAIM}" >"${BATS_TEST_TMPDIR}/reply.1"
  printf '200\n{"isHeld":true,"hasAnswer":true}' >"${BATS_TEST_TMPDIR}/reply.2"
  printf '200\n{"id":"%s","digest":"%s","answer":"deny"}' "${CALL_ID}" "${CALL_DIGEST}" >"${BATS_TEST_TMPDIR}/reply.3"
  start_stub
  cat >"${script}" <<'SCRIPT'
set -Eeuo pipefail
source "$1"
[[ -z "${NO_FILES:-}" ]] || ulimit -S -f 0
held="$(queue_open_held_call "$2" "$3" <"$4")"
queue_ask_held_call "$2" "${held}"
queue_collect_held_call "$2" "${held}" "$3"
echo taken
SCRIPT
  run --separate-stderr bash "${script}" "${GA}/scripts/lib/queue-session.sh" "${ATRIUM_MONITOR_PORT}" "${CALL_DIGEST}" "$1"
  [[ "${status}" -eq 0 && "${output}" == $'answered\ntaken' && -z "${stderr}" ]] || {
    echo "status=${status} output=${output} stderr=${stderr}"
    return 1
  }
}

# <row name> <status> <output> → fails unless the last run ended so and wrote nothing beside it
assert_judged() {
  [[ "${status}" -eq "$2" && "${output}" == "$3" && -z "${stderr}" ]] || {
    echo "row $1: status=${status} output=${output} stderr=${stderr}, expected $2 '$3'"
    return 1
  }
}

# <function and its arguments behind the port> with rows "name|HTTP status, or down|reply|status|output" on fd 3 → each
# judged as its row says; a hang comes last, as the stand-in answers no one else meanwhile
assert_reply_rows() {
  local label code body want_status want_output rows=0 port
  start_stub
  while IFS='|' read -r label code body want_status want_output <&3; do
    port="${ATRIUM_MONITOR_PORT}"
    if [[ "${code}" == down ]]; then port=1; else set_reply "${code}" "${body}"; fi
    run_lib "$1" "${port}" "${@:2}" <<<'{"hook_event_name":"PermissionRequest"}'
    assert_judged "${label}" "${want_status}" "${want_output}" || return 1
    rows=$((rows + 1))
  done
  [[ "${rows}" -gt 1 ]]
}

@test "a permission call is handed over byte for byte with its digest, and only its claim comes back" {
  local event="${BATS_TEST_TMPDIR}/event" sent
  start_stub
  set_reply 201 "{\"note\":\"more\",\"nonce\":\"${CALL_NONCE}\",\"id\":\"${CALL_ID}\"}"
  printf '{ "tool_input" :\r\n\t{"command":"echo \\u0061 \\/ caf\303\251 \360\237\224\222 1.20e5"},\n "tool_input_end":1.0}\n\n' >"${event}"
  # the permission hook's own shell and word splitting
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run --separate-stderr /bin/bash -c 'IFS=$'"'"'\n\t'"'"'; source "$1"; queue_open_held_call "$2" "$3"' \
    _ "${GA}/scripts/lib/queue-session.sh" "${ATRIUM_MONITOR_PORT}" "${CALL_DIGEST}" <"${event}"
  assert_judged open 0 "${CALL_CLAIM}" || return 1
  sent="$(jq -r '[.method, .path, .headers["content-type"], .headers["x-glass-atrium-call-digest"]] | join(" ")' "${BATS_TEST_TMPDIR}/requests.log")"
  [[ "${sent}" == "POST /api/queue/held-calls/open application/octet-stream ${CALL_DIGEST}" ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
  jq -j .body "${BATS_TEST_TMPDIR}/requests.log" | cmp - "${event}"
}

@test "the later two questions carry the claim as their body and nothing else" {
  local event="${BATS_TEST_TMPDIR}/event" sent want
  printf '{}' >"${event}"
  run_denied_call "${event}" || return 1
  sent="$(jq -c '[.path, .headers["content-type"], .body]' "${BATS_TEST_TMPDIR}/requests.log" | tail -n 2)"
  want="$(jq -nc --arg claim "${CALL_CLAIM}" '("ask", "collect") | ["/api/queue/held-calls/" + ., "application/json", $claim]')"
  [[ "${sent}" == "${want}" ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

# The stand-ins note names alone, never a value of the environment. The exported names are those the library's own
# variables carry: a local takes an inherited name's export mark.
@test "no program the three questions start is told the call, its id or its one-time value by argument or environment" {
  local event="${BATS_TEST_TMPDIR}/event" log="${BATS_TEST_TMPDIR}/child-argv.log" leaks="${BATS_TEST_TMPDIR}/leaks.log" tool
  : >"${log}"
  : >"${leaks}"
  for tool in curl jq; do
    cat >"${BATS_TEST_TMPDIR}/bin/${tool}" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "${tool} \$*" >>"${log}"
while IFS= read -r name; do
  [[ "\${name}" =~ ^[A-Za-z_][A-Za-z0-9_]*\$ ]] || continue
  case "\${!name}" in *call-sentinel* | *"${CALL_ID}"* | *"${CALL_NONCE}"*) printf '%s\n' "\${name}" >>"${leaks}" ;; esac
done < <(compgen -e)
exec "$(PATH="${PATH#*:}" command -v "${tool}")" "\$@"
SHIM
    chmod 755 "${BATS_TEST_TMPDIR}/bin/${tool}"
  done
  printf '{"tool_input":{"command":"echo call-sentinel"}}' >"${event}"
  export held=x reply=x claim=x id=x nonce=x release=x body=x state=x call=x
  run_denied_call "${event}" || return 1
  [[ "$(grep -c '^curl ' "${log}")" -eq 3 && "$(grep -c '^jq ' "${log}")" -ge 3 ]] || {
    cat "${log}"
    return 1
  }
  if grep -qF -e call-sentinel -e "${CALL_ID}" -e "${CALL_NONCE}" "${log}"; then
    cat "${log}"
    return 1
  fi
  # `held` is the script's own variable, not the library's → its planted mark shows that the stand-ins see one
  [[ "$(sort -u "${leaks}")" == held ]] || {
    echo "in a child's environment: $(sort -u "${leaks}")"
    return 1
  }
}

# File-size limit 0 and the real curl, as in the row on a body past the pipe buffer
@test "the three questions write no file, past the pipe buffer too" {
  local event="${BATS_TEST_TMPDIR}/event"
  jq -cn --arg pad "$(seq -f 'padding line %05g' 1 6000)" '{tool_input: {command: $pad}}' >"${event}"
  PATH="${PATH#*:}" NO_FILES=1 run_denied_call "${event}" || return 1
  [[ "$(jq -j 'select(.path == "/api/queue/held-calls/open") | .body' "${BATS_TEST_TMPDIR}/requests.log")" == "$(<"${event}")" ]]
}

@test "an open gives no claim but for an id and a one-time value in their exact form" {
  assert_reply_rows queue_open_held_call "${CALL_DIGEST}" 3<<ROWS
its own reply|201|${CALL_CLAIM}|0|${CALL_CLAIM}
answering off|409|{"error":"answering_off","reason":"do this instead"}|2|off
a full store|429|{"error":"held_call_cap","reason":"do this instead"}|2|full
another refusal|409|{"error":"session_not_live"}|2|
a refusal that is a list|400|["held_call_cap"]|2|
a failing monitor|500|{"error":"internal"}|1|
no monitor|down||1|
another page|200|<html>ok</html>|2|
an empty reply|201||2|
a list|201|[${CALL_CLAIM}]|2|
two replies in one|201|${CALL_CLAIM}${CALL_CLAIM}|2|
no value|201|{"id":"${CALL_ID}"}|2|
a value one short|201|{"id":"${CALL_ID}","nonce":"${CALL_NONCE%?}"}|2|
a value one long|201|{"id":"${CALL_ID}","nonce":"${CALL_NONCE}A"}|2|
a value with a letter outside its set|201|{"id":"${CALL_ID}","nonce":"${CALL_NONCE%?}+"}|2|
a value with a line end|201|{"id":"${CALL_ID}","nonce":"${CALL_NONCE}\\n"}|2|
no id|201|{"nonce":"${CALL_NONCE}"}|2|
an id that is a number|201|{"id":41,"nonce":"${CALL_NONCE}"}|2|
an id with more behind it|201|{"id":"${CALL_ID}/press","nonce":"${CALL_NONCE}"}|2|
a silent monitor|hang||1|
ROWS
}

@test "an ask tells held, answered and gone apart, and takes no other reply for one of them" {
  assert_reply_rows queue_ask_held_call "${CALL_CLAIM}" 3<<'ROWS'
still held|200|{"isHeld":true,"hasAnswer":false}|0|held
an answer waits|200|{"isHeld":true,"hasAnswer":true,"note":"print this"}|0|answered
let go|200|{"isHeld":false,"hasAnswer":false}|0|gone
an answer to a call nobody holds|200|{"isHeld":false,"hasAnswer":true}|2|
words for truth values|200|{"isHeld":"true","hasAnswer":"false"}|2|
half a reply|200|{"isHeld":true}|2|
two replies in one|200|{"isHeld":true,"hasAnswer":false}{"isHeld":true,"hasAnswer":false}|2|
another page|200|ok|2|
a refusal|400|{"error":"invalid"}|2|
a failing monitor|503|{"isHeld":true,"hasAnswer":false}|1|
no monitor|down||1|
a silent monitor|hang||1|
ROWS
}

@test "a collect says yes only to the deny of its own call, by id and digest, and never passes on a word of the reply" {
  assert_reply_rows queue_collect_held_call "${CALL_CLAIM}" "${CALL_DIGEST}" 3<<ROWS
its own deny|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"deny"}|0|
its own deny with instructions|200|{"answer":"deny","message":"run make instead","digest":"${CALL_DIGEST}","id":"${CALL_ID}"}|0|
nothing to collect|200|{"answer":null}|2|
an allow|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"allow"}|2|
an answer with more behind it|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"deny "}|2|
an answer in a list|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":["deny"]}|2|
another call's id|200|{"id":"${SESSION_ID}","digest":"${CALL_DIGEST}","answer":"deny"}|2|
no id|200|{"digest":"${CALL_DIGEST}","answer":"deny"}|2|
another digest|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST/4b/4c}","answer":"deny"}|2|
a short digest|200|{"id":"${CALL_ID}","digest":"${CALL_DIGEST%?}","answer":"deny"}|2|
no digest|200|{"id":"${CALL_ID}","answer":"deny"}|2|
two replies in one|200|{"answer":null}{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"deny"}|2|
another page|200|deny|2|
a refusal that carries a deny|403|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"deny"}|2|
a failing monitor that carries a deny|500|{"id":"${CALL_ID}","digest":"${CALL_DIGEST}","answer":"deny"}|1|
no monitor|down||1|
ROWS
}

@test "a question about a held call goes to the port it was given or nowhere, and not at all without its digest or claim" {
  local label question port first second
  start_stub
  # what every other request of the library falls back to
  export QUEUE_PINNED_PORT="${ATRIUM_MONITOR_PORT}"
  # a deny whose id and digest are missing just as the caller's are
  set_reply 200 '{"id":"","digest":"","answer":"deny","isHeld":true,"hasAnswer":true}'
  while IFS='|' read -r label question port first second; do
    [[ "${port}" != own ]] || port="${ATRIUM_MONITOR_PORT}"
    run_lib "queue_${question}_held_call" "${port}" "${first}" "${second}" <<<'{}'
    assert_judged "${label}" 2 "" || return 1
  done <<ROWS
no port, open|open||${CALL_DIGEST}|
no port, ask|ask||${CALL_CLAIM}|
no port, collect|collect||${CALL_CLAIM}|${CALL_DIGEST}
port 0|ask|0|${CALL_CLAIM}|
a port with a path|ask|${ATRIUM_MONITOR_PORT}/x|${CALL_CLAIM}|
another host behind the port|ask|${ATRIUM_MONITOR_PORT}@127.0.0.2|${CALL_CLAIM}|
no digest, open|open|own||
a short digest, open|open|own|${CALL_DIGEST%?}|
no digest, collect|collect|own|${CALL_CLAIM}|
no claim, ask|ask|own||
no claim, collect|collect|own||${CALL_DIGEST}
a claim without its value|collect|own|{"id":"${CALL_ID}"}|${CALL_DIGEST}
a claim with a field more|ask|own|${CALL_CLAIM%\}},"answer":"deny"}|
ROWS
  [[ ! -s "${BATS_TEST_TMPDIR}/requests.log" ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

@test "the held call's routes, digest header, one-time value and two refusals read here as the monitor writes them" {
  local schemas="${GA}/monitor/src/server/queue/schemas.ts" routes="${GA}/monitor/src/server/routes/queue.ts" header value question
  local store="${GA}/monitor/src/server/queue/held-calls.ts" refusal
  header="$(sed -n 's/^export const CALL_DIGEST_HEADER = "\(.*\)";$/\1/p' "${schemas}")"
  value="$(sed -n 's/^export const heldCallClaimSchema = .*regex(\/^\(.*\)\$\/u).*$/\1/p' "${schemas}")"
  # shellcheck disable=SC2016  # the inner script expands its own arguments
  run --separate-stderr bash -c 'source "$1"; printf "%s\n" "${QUEUE_CALL_DIGEST_HEADER}" "${QUEUE_CLAIM_SHAPE}" "${QUEUE_HELD_CALL_ROUTE}"' \
    _ "${GA}/scripts/lib/queue-session.sh"
  [[ -n "${header}" && "${lines[0]}" == "${header}" && -n "${value}" && "${lines[1]}" == *"\"nonce\":\"${value}\""* ]] || {
    echo "monitor: ${header} ${value}, library: ${output}"
    return 1
  }
  for question in open ask collect; do
    grep -qF "app.post(\"${lines[2]}/${question}\"" "${routes}" || {
      echo "no route for ${question}"
      return 1
    }
  done
  for refusal in answering_off held_call_cap; do
    grep -qE "new QueueRequestError\(4[0-9]{2}, \"${refusal}\"" "${routes}" "${store}" || {
      echo "no refusal ${refusal}"
      return 1
    }
  done
}
