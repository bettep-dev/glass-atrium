#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154,SC2312  # BATS_* and run results are set by bats, a helper reads the run it follows; a masked status fails its comparison
# queue-permission-prompt.bats — the permission hook reports a waiting prompt and its end to the monitor, and says nothing
# to the host: no output and exit 0 on every path, so the prompt is always answered at the terminal.
#
# Every row runs a copy made of the hook and of the files its own loads lead to, nothing else, so a load this suite
# does not see fails every row. Hermetic: a stand-in monitor on a port the system hands out, a sandbox home.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
HOOK=hooks/queue-permission-prompt.sh
SESSION=8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13
TURN=5b0e6d1c-92f4-4a7e-8c35-d1f0a4b7e962
AGENT='{"agent_id":"a7c3e9f1d2b4c6e8","agent_type":"general-purpose"}'
# a source or dot command where a command may stand; the word after jq's own dot is an operator, never a path
LOAD_LINE='(^|[;&|{(!]|then|do|else)[[:space:]]*(source[[:space:]]|\.[[:space:]]+[^[:space:]]*["$/.])'
# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"

setup() {
  HOME="${BATS_TEST_TMPDIR}/home"
  ROOT="${HOME}/.glass-atrium"
  export HOME CLAUDE_CODE_ENTRYPOINT=cli
  # never ROOT: a mark the hook kept here, not in its own install, fails the planted-root row
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data-root"
  unset CLAUDE_JOB_DIR CLAUDE_PROJECT_DIR ATRIUM_MONITOR_PORT
  mkdir -p "${ROOT}"
  cd -- "${HOME}" || return 1
}

teardown() {
  stop_stub
  if [[ -n "${OWNER_PID:-}" ]]; then
    kill "${OWNER_PID}" 2>/dev/null || true
    wait "${OWNER_PID}" 2>/dev/null || true
  fi
}

# <file> → the files it names by the folder it stands in, one path from the tree's root per line; status 1 and the
# line itself for a load that names no file that way
get_named_files() {
  local file="$1" text line name folder
  # a comment names, but loads nothing
  text="$(sed -E 's/^[[:space:]]*#.*//' "${GA}/${file}")"
  while IFS= read -r line; do
    # shellcheck disable=SC2016  # the text a load line holds
    [[ -z "${line}" || "${line}" == *'"${BASH_SOURCE[0]%/*}/'* ]] || {
      printf 'unresolved load in %s: %s\n' "${file}" "${line}"
      return 1
    }
  done <<<"$(grep -E "${LOAD_LINE}" <<<"${text}" || true)"
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    name="${name#*%/\*\}/}"
    folder="$(cd -- "${GA}/${file%/*}/$(dirname -- "${name}")" && pwd -P)" || return 1
    printf '%s/%s\n' "${folder#"$(cd -- "${GA}" && pwd -P)"/}" "${name##*/}"
  done <<<"$(grep -oE '\$\{BASH_SOURCE\[0\]%/\*\}/[A-Za-z0-9_./-]+' <<<"${text}" || true)"
}

# → the hook and every file it loads or runs, directly or through another one, each once; status 1 at an unresolved load
get_loaded_files() {
  local seen=$'\n' queue="${HOOK}" file named
  while [[ -n "${queue}" ]]; do
    file="${queue%%$'\n'*}"
    queue="${queue#"${file}"}"
    queue="${queue#$'\n'}"
    [[ "${seen}" != *$'\n'"${file}"$'\n'* ]] || continue
    seen+="${file}"$'\n'
    named="$(get_named_files "${file}")" || {
      printf '%s\n' "${named}"
      return 1
    }
    [[ -z "${named}" ]] || queue+="${queue:+$'\n'}${named}"
  done
  printf '%s' "${seen#$'\n'}"
}

# → the copy under test
make_install() {
  local file
  while IFS= read -r file; do
    mkdir -p "${ROOT}/${file%/*}"
    cp -p "${GA}/${file}" "${ROOT}/${file}"
  done <<<"$(get_loaded_files)"
}

# <install root> <text> → what that install has recorded as the monitor's port, as scripts/render-monitor-env.sh writes it
put_pin() {
  mkdir -p "$1/data"
  (umask 077 && printf '%s\n' "$2" >"$1/data/monitor-port.pin")
}

# a stand-in monitor on a new port, recorded in the copy's install → STUB_PORT
record_stub() {
  start_stub
  STUB_PORT="${ATRIUM_MONITOR_PORT}"
  unset ATRIUM_MONITOR_PORT
  put_pin "${ROOT}" "${STUB_PORT}"
}

# a stand-in monitor whose port the copy's install has recorded, and a session of the host's own
start_monitor() {
  make_install
  set_reply 200 '{"reportId":"3d0a7c55-1e1f-4a66-9b0c-5c1b0f6f2d10"}'
  record_stub
  start_owner
}

# <tool> <tool input> [more fields] → the host's event
build_event() {
  local more='{}'
  [[ $# -lt 3 ]] || more="$3"
  jq -nc --arg session "${SESSION}" --arg turn "${TURN}" --arg tool "$1" --argjson input "$2" --argjson more "${more}" \
    '{session_id: $session, transcript_path: "/srv/t.jsonl", cwd: "/srv/shop", prompt_id: $turn, permission_mode: "default",
      hook_event_name: "PermissionRequest", tool_name: $tool, tool_input: $input} + $more'
}

# <event name> [more fields] → the host's event at an agent's end of a batch, or of its turn, holding text no report may
build_end() {
  local more='{}'
  [[ $# -lt 2 ]] || more="$2"
  jq -nc --arg session "${SESSION}" --arg turn "${TURN}" --arg name "$1" --argjson more "${more}" \
    '{session_id: $session, transcript_path: "/srv/t.jsonl", cwd: "/srv/shop", prompt_id: $turn, permission_mode: "default",
      hook_event_name: $name, last_assistant_message: "unsent",
      tool_calls: [{tool_name: "Bash", tool_input: {command: "unsent"}, tool_response: "unsent"}]} + $more'
}

# → the events the install binds this hook to beside the prompt's own, one per line
get_end_events() {
  sed -n $'s/^ *"\\([A-Za-z]*\\)\tqueue-permission-prompt\\.sh\t"$/\\1/p' "${GA}/lib/ga-env.sh" | grep -v '^PermissionRequest$'
}

# <event name> → the host's event of that name: a prompt of the main session, or the end of its wait
build_bound() {
  if [[ "$1" == PermissionRequest ]]; then build_event Bash '{"command":"make"}'; else build_end "$1"; fi
}

# → the least of the timeouts, in seconds, after which the host itself ends this hook
get_host_limit() {
  grep -F queue-permission-prompt.sh "${GA}/lib/ga-env.sh" | sed -n 's/.*timeout[^0-9]*\([0-9]*\)}.*/\1/p' | sort -n | head -n 1
}

# <event> [environment entry…] → the hook as the host starts it: the bound command, an absolute path, through a shell
run_hook() {
  run --separate-stderr env "${@:2}" /bin/sh -c "'${ROOT}/hooks/queue-permission-prompt.sh'" <<<"$1"
}

# <row name> → fails unless the hook said nothing and ended with 0
assert_silent() {
  [[ "${status}" -eq 0 && -z "${output}" && -z "${stderr}" ]] || {
    echo "$1: exit ${status}, stdout '${output}', stderr '${stderr}'"
    return 1
  }
}

# <row name> <count> → fails unless the stand-in has got that many requests in all
assert_requests() {
  local count
  count="$(request_count)"
  [[ "${count}" -eq "$2" ]] || {
    echo "$1: ${count} requests, expected $2"
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
}

# → the last request's body
get_report() {
  tail -n 1 "${BATS_TEST_TMPDIR}/requests.log" | jq -r .body
}

@test "a prompt of the main session is reported once, with the program's name and nothing else of the command" {
  start_monitor
  run_hook "$(build_event Bash '{"command":"git push origin main","description":"Publish the branch"}')"
  assert_silent report || return 1
  assert_requests report 1 || return 1
  jq -e '.method == "POST" and .path == "/api/queue/permission-prompts" and .headers["content-type"] == "application/json"' \
    "${BATS_TEST_TMPDIR}/requests.log" >/dev/null || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
  [[ "$(get_report)" == "{\"sessionId\":\"${SESSION}\",\"promptId\":\"${TURN}\",\"agent\":null,\"tool\":\"Bash\",\"target\":\"git\"}" ]] || {
    get_report
    return 1
  }
}

@test "a prompt inside an agent names that agent, and an unusable agent id is never reported as the main session's" {
  local name more want
  start_monitor
  while IFS='|' read -r name more want; do
    run_hook "$(build_event Bash '{"command":"make"}' "${more}")"
    assert_silent "${name}" || return 1
    [[ "$(get_report | jq -c .agent)" == "${want}" ]] || {
      echo "${name}: $(get_report)"
      return 1
    }
  done <<'ROWS'
a subagent|{"agent_id":"a7c3e9f1d2b4c6e8","agent_type":"general-purpose"}|{"id":"a7c3e9f1d2b4c6e8","type":"general-purpose"}
an agent without a type|{"agent_id":"a7c3e9f1d2b4c6e8"}|{"id":"a7c3e9f1d2b4c6e8","type":""}
ROWS
  run_hook "$(build_event Bash '{"command":"make"}' '{"agent_id":7}')"
  assert_silent "a number for an agent id" || return 1
  assert_requests "a number for an agent id" 2
}

@test "every other event the hook is bound to ends the wait of the agent it names, with nothing of what that agent did" {
  local event more agent count=0
  start_monitor
  [[ -n "$(get_end_events)" ]] || {
    echo "the hook is bound to no event that ends a wait"
    return 1
  }
  while IFS= read -r event; do
    for more in '{}' "${AGENT}"; do
      agent="$(jq -c '.agent_id' <<<"${more}")"
      run_hook "$(build_event WebFetch '{"url":"https://example.com/a"}' "${more}")"
      run_hook "$(build_end "${event}" "${more}")"
      assert_silent "${event} ${agent}" || return 1
      count=$((count + 2))
      assert_requests "${event} ${agent}" "${count}" || return 1
      [[ "$(tail -n 1 "${BATS_TEST_TMPDIR}/requests.log" | jq -r .path)" == /api/queue/permission-prompts/end \
        && "$(get_report)" == "{\"sessionId\":\"${SESSION}\",\"agentId\":${agent}}" ]] || {
        echo "${event} ${agent}: $(tail -n 1 "${BATS_TEST_TMPDIR}/requests.log")"
        return 1
      }
    done
  done <<<"$(get_end_events)"
}

@test "an end goes out only for an agent whose prompt was reported, and only once" {
  local event
  start_monitor
  event="$(get_end_events | head -n 1)"
  run_hook "$(build_end "${event}")"
  assert_requests "an end without a report" 0 || return 1
  run_hook "$(build_event Bash '{"command":"make"}' "${AGENT}")"
  run_hook "$(build_end "${event}")"
  run_hook "$(build_end "${event}" '{"agent_id":"a1d5b7f3e9c20486"}')"
  run_hook "$(build_end "${event}" '{"agent_id":7}')"
  assert_silent "a number for an agent id" || return 1
  assert_requests "the ends of agents without a report" 1 || return 1
  run_hook "$(build_end "${event}" "${AGENT}")"
  run_hook "$(build_end "${event}" "${AGENT}")"
  assert_silent "a second end" || return 1
  assert_requests "the reported agent's end, twice" 2
}

@test "an end the monitor gave no answer to is told again at the agent's next event" {
  local event
  start_monitor
  event="$(get_end_events | head -n 1)"
  run_hook "$(build_event Bash '{"command":"make"}')"
  set_reply 500 '{"error":"internal"}'
  run_hook "$(build_end "${event}")"
  assert_silent "a failing monitor" || return 1
  set_reply 200 '{"reportId":null}'
  run_hook "$(build_end "${event}")"
  run_hook "$(build_end "${event}")"
  assert_requests "a report, a failed end, its repeat, and an end already told" 3
}

@test "an end told while its report was still on its way is told again at the agent's next event" {
  local event
  start_monitor
  event="$(get_end_events | head -n 1)"
  build_end "${event}" >"${BATS_TEST_TMPDIR}/end"
  # the scan stands between the hook's start and its request
  printf '%q <%q >/dev/null 2>&1\nexit 0\n' "${ROOT}/${HOOK}" "${BATS_TEST_TMPDIR}/end" >"${ROOT}/scripts/lib/secret-scan.sh"
  run_hook "$(build_event Bash '{"command":"make"}')"
  assert_silent "a report overtaken by its end" || return 1
  [[ "$(jq -r .path "${BATS_TEST_TMPDIR}/requests.log")" == $'/api/queue/permission-prompts/end\n/api/queue/permission-prompts' ]] || {
    cat "${BATS_TEST_TMPDIR}/requests.log"
    return 1
  }
  run_hook "$(build_end "${event}")"
  assert_requests "the next event" 3
}

@test "the report names one short field by tool and leaves out every field it is not sure of" {
  local name tool input want report count=0
  start_monitor
  while IFS='|' read -r name tool input want; do
    run_hook "$(build_event "${tool}" "${input}")"
    assert_silent "${name}" || return 1
    # a report that never went out would leave the row before it to be read
    count=$((count + 1))
    assert_requests "${name}" "${count}" || return 1
    report="$(get_report)"
    [[ "$(jq -r '.target // "(none)"' <<<"${report}")" == "${want}" && "$(jq -r .tool <<<"${report}")" == "${tool}" ]] || {
      echo "${name}: ${report}"
      return 1
    }
  done <<'ROWS'
a leading setting|Bash|{"command":"MODE=unsent npm publish"}|(none)
a quoted path|Bash|{"command":"\"/opt/My Tools/unsent\" --all"}|(none)
two programs|Bash|{"command":"make && unsent"}|(none)
a second line|Bash|{"command":"make\nunsent"}|(none)
a substitution|Bash|{"command":"echo $(unsent)"}|(none)
a program with a version|Bash|{"command":"  clang-format-18.1 -i unsent "}|clang-format-18.1
a program between tabs|Bash|{"command":"\tmake\t-j4"}|make
a program with signs in its name|Bash|{"command":"g++ unsent.cc"}|g++
a program before a carriage return|Bash|{"command":"ls\r"}|ls
a program at the longest name shown|Bash|{"command":"1111111111111111111111111111111111111111111111111111111111111111"}|1111111111111111111111111111111111111111111111111111111111111111
a program one letter past it|Bash|{"command":"11111111111111111111111111111111111111111111111111111111111111111"}|(none)
a path to a program|Bash|{"command":"./unsent"}|(none)
a list of two programs|Bash|{"command":"ls; unsent"}|(none)
a pipe|Bash|{"command":"ls \u007c unsent"}|(none)
a process substitution|Bash|{"command":"cat <(unsent)"}|(none)
a substitution between backticks|Bash|{"command":"echo `unsent`"}|(none)
a redirection joined to its program|Bash|{"command":"unsent>out"}|(none)
an option alone|Bash|{"command":"-unsent"}|(none)
an empty command|Bash|{"command":""}|(none)
a command that is no text|Bash|{"command":["unsent"]}|(none)
a written file|Write|{"file_path":"/srv/shop/cart.ts","content":"unsent"}|/srv/shop/cart.ts
an edited file|Edit|{"file_path":"/srv/shop/cart.ts","old_string":"unsent","new_string":"unsent"}|/srv/shop/cart.ts
a read file|Read|{"file_path":"/srv/shop/cart.ts"}|/srv/shop/cart.ts
a notebook|NotebookEdit|{"notebook_path":"/srv/shop/a.ipynb","new_source":"unsent"}|/srv/shop/a.ipynb
an address without its query and mark|WebFetch|{"url":"https://example.com/@shop/guide?q=unsent#unsent","prompt":"unsent"}|https://example.com/@shop/guide
an address with an account in it|WebFetch|{"url":"https://unsent@example.com/guide","prompt":"unsent"}|(none)
an address that is none|WebFetch|{"url":"unsent.example.com","prompt":"unsent"}|(none)
an address that starts with its query|WebFetch|{"url":"?q=unsent","prompt":"unsent"}|(none)
the first question|AskUserQuestion|{"questions":[{"question":"Which port?","options":["unsent"]},{"question":"unsent"}]}|Which port?
a plan|ExitPlanMode|{"plan":"unsent"}|(none)
a tool of a server|mcp__shop__order|{"query":"unsent"}|(none)
ROWS
  if grep -q unsent "${BATS_TEST_TMPDIR}/requests.log"; then
    echo "a part of the call that no notice shows was sent"
    return 1
  fi
}

@test "a field goes out only when the secret scan called it clean, and reaches the scan by its standard input alone" {
  local name body want scanner="${ROOT}/scripts/lib/secret-scan.sh" seen="${BATS_TEST_TMPDIR}/seen"
  start_monitor
  while IFS='|' read -r name body want; do
    # the scan's own contract: 0 clean, 3 a match, any other status no scan
    printf '{ cat; printf "%%s\\n" "$#"; /usr/bin/env; } >%q\n%s\n' "${seen}" "${body}" >"${scanner}"
    run_hook "$(build_event Write '{"file_path":"/srv/shop/cart.ts","content":"x"}')" report=inherited event=inherited
    assert_silent "${name}" || return 1
    [[ "$(get_report)" == *"\"tool\":\"Write\"${want}}" ]] || {
      echo "${name}: $(get_report)"
      return 1
    }
    [[ "$(head -n 2 "${seen}")" == $'/srv/shop/cart.ts\n0' && "$(grep -c cart.ts "${seen}")" -eq 1 ]] || {
      # these lines alone → the environment recorded with them can hold credentials
      echo "${name}: the field stands in these lines the scan was handed: $(grep -n cart.ts "${seen}")"
      return 1
    }
  done <<'ROWS'
clean|exit 0|,"target":"/srv/shop/cart.ts"
a match|echo SEC; exit 3|
a scan that failed|exit 1|
ROWS
  mv "${scanner}" "${scanner}.away"
  run_hook "$(build_event Write '{"file_path":"/srv/shop/cart.ts","content":"x"}')"
  assert_silent "no scanner" || return 1
  [[ "$(get_report)" == *'"tool":"Write"}' ]] || {
    get_report
    return 1
  }
}

@test "a call of several megabytes, or a field too long to send, still raises its report" {
  start_monitor
  run_hook "$(build_event Write '{"file_path":"/srv/a.txt"}' | jq -c '.tool_input.content = "x" * 3000000')"
  assert_silent "three megabytes of content" || return 1
  [[ "$(get_report | jq -r .target)" == /srv/a.txt ]] || {
    get_report | head -c 300
    return 1
  }
  # grown behind a pipe → Linux takes no single argument over 128 KiB
  run_hook "$(build_event AskUserQuestion '{"questions":[{}]}' | jq -c '.tool_input.questions[0].question = "\u0001" * 60000')"
  assert_silent "a question of 60 000 characters" || return 1
  [[ "$(get_report)" == *'"tool":"AskUserQuestion"}' ]] || {
    get_report | head -c 300
    return 1
  }
}

# the sender, given no port, looks for one itself and ends at the shipped default → asked at all, it fails the row
@test "a recorded port that is missing, malformed, a link or writable by others sends nothing, to no port at all" {
  local name text form pin="${ROOT}/data/monitor-port.pin" asked="${BATS_TEST_TMPDIR}/asked" count=0
  start_monitor
  printf 'queue_send() { echo asked >>%q; return 1; }\n' "${asked}" >>"${ROOT}/scripts/lib/queue-session.sh"
  : >"${asked}"
  while IFS='|' read -r name text form; do
    count=$((count + 1))
    [[ ! -e "${pin}" && ! -L "${pin}" ]] || mv -- "${pin}" "${BATS_TEST_TMPDIR}/used.${count}"
    put_pin "${ROOT}" "${text/PORT/${STUB_PORT}}"
    case "${form}" in
      file) ;;
      [0-7]*) chmod "${form}" "${pin}" ;;
      *) mv -- "${pin}" "${BATS_TEST_TMPDIR}/elsewhere.${count}" ;;
    esac
    case "${form}" in
      link) ln -s "${BATS_TEST_TMPDIR}/elsewhere.${count}" "${pin}" ;;
      dangling) ln -s "${BATS_TEST_TMPDIR}/nowhere" "${pin}" ;;
      folder) mkdir "${pin}" ;;
      *) ;;
    esac
    run_hook "$(build_event Bash '{"command":"make"}')" ATRIUM_MONITOR_PORT="${STUB_PORT}" QUEUE_PINNED_PORT="${STUB_PORT}"
    assert_silent "${name}" || return 1
    [[ ! -s "${asked}" && ! -e "${ROOT}/data/queue" ]] || {
      echo "${name}: sent, or marked as sent"
      return 1
    }
  done <<'ROWS'
nothing recorded||missing
a link to a good record|PORT|link
a link to nothing|PORT|dangling
a folder|PORT|folder
writable by its group|PORT|620
writable by others|PORT|602
an empty record||file
a word|port|file
a port with a space behind it|PORT |file
a port with a sign|+PORT|file
port zero|0|file
a port past the last one|65536|file
six digits|065535|file
ROWS
  # the sender these rows never reach is the one a good record reaches
  mv -- "${pin}" "${BATS_TEST_TMPDIR}/used"
  put_pin "${ROOT}" "${STUB_PORT}"
  run_hook "$(build_event Bash '{"command":"make"}')"
  [[ -s "${asked}" ]] || {
    echo "a good record reached no sender"
    return 1
  }
}

@test "a file another user owns is not vouched for, though nobody else can write it" {
  local foreign=/etc/hosts own="${BATS_TEST_TMPDIR}/hosts"
  [[ ! -O "${foreign}" ]] || skip "this user owns ${foreign}"
  cp "${foreign}" "${own}"
  chmod 644 "${own}"
  # shellcheck source-path=SCRIPTDIR source=../lib/monitor-port-pin.sh
  source "${GA}/hooks/lib/monitor-port-pin.sh"
  hook_owner_only_file "${own}" || {
    echo "refused a file of this user's own"
    return 1
  }
  run hook_owner_only_file "${foreign}"
  [[ "${status}" -eq 1 ]] || {
    echo "status ${status} for another user's file"
    return 1
  }
}

@test "whatever the monitor answers, on every event the hook is bound to, the host sees nothing and is not kept past its limit" {
  local name reply body event limit count=0
  local decision='{"decision":"block","reason":"r","continue":false,"hookSpecificOutput":{"hookEventName":"PermissionRequest","permissionDecision":"allow","decision":{"behavior":"allow"}}}'
  start_monitor
  limit="$(get_host_limit)"
  while IFS='|' read -r name reply body; do
    for event in PermissionRequest $(get_end_events); do
      # a stand-in that still holds the row before it open answers nobody else
      stop_stub
      set_reply 200 '{"reportId":null}'
      record_stub
      if [[ "${event}" != PermissionRequest ]]; then
        run_hook "$(build_bound PermissionRequest)"
        count=$((count + 1))
      fi
      set_reply "${reply}" "${body/DECISION/${decision}}"
      if [[ "${reply}" == away ]]; then stop_stub; else count=$((count + 1)); fi
      SECONDS=0
      run_hook "$(build_bound "${event}")"
      assert_silent "${name}, ${event}" || return 1
      ((SECONDS < limit)) || {
        echo "${name}, ${event}: ${SECONDS} s of ${limit}"
        return 1
      }
      assert_requests "${name}, ${event}" "${count}" || return 1
    done
  done <<'ROWS'
a decision|200|DECISION
a decision with a refusal|429|DECISION
a decision with a failure|500|DECISION
garbage|200|}{"behavior":"allow"
no answer|hang|DECISION
nobody at the port|away|DECISION
ROWS
  [[ "$(jq -r .path "${BATS_TEST_TMPDIR}/requests.log" | sort -u)" == $'/api/queue/permission-prompts\n/api/queue/permission-prompts/end' ]] || {
    jq -r .path "${BATS_TEST_TMPDIR}/requests.log" | sort | uniq -c
    return 1
  }
}

@test "a step ahead of the request that never ends is cut off, and nothing is reported" {
  start_monitor
  printf '%s\n' 'get_session_kind() { /bin/sleep 60; }' >>"${ROOT}/hooks/lib/session-kind.sh"
  SECONDS=0
  run_hook "$(build_event Bash '{"command":"make"}')"
  assert_silent "a step without an end" || return 1
  ((SECONDS < $(get_host_limit))) || {
    echo "${SECONDS} s"
    return 1
  }
  assert_requests "a step without an end" 0
}

@test "an event the hook cannot read, or that names no session, turn or tool, reports nothing" {
  local event good
  start_monitor
  good="$(build_event Bash '{"command":"make"}')"
  for event in '' 'null' '[]' '"text"' '{' "${good%\}}" "${good}${good}" \
    "$(jq -c 'del(.session_id)' <<<"${good}")" "$(jq -c 'del(.prompt_id)' <<<"${good}")" \
    "$(jq -c '.tool_name = ""' <<<"${good}")" "$(jq -c '.session_id = 7' <<<"${good}")" \
    "$(jq -c '.hook_event_name = "PreToolUse"' <<<"${good}")"; do
    run_hook "${event}"
    assert_silent "'${event:0:60}'" || return 1
    assert_requests "'${event}'" 0 || return 1
  done
  # the event the rows above alter is reported
  run_hook "${good}"
  assert_requests "the whole event" 1
}

@test "a run nobody sits at reports nothing, and a background job's session does" {
  start_monitor
  run_hook "$(build_event Bash '{"command":"make"}')" CLAUDE_CODE_ENTRYPOINT=sdk-cli
  assert_silent "a headless run" || return 1
  assert_requests "a headless run" 0 || return 1
  run_hook "$(build_event Bash '{"command":"make"}')" CLAUDE_JOB_DIR="${BATS_TEST_TMPDIR}/job"
  assert_silent "a background job" || return 1
  assert_requests "a background job" 1
}

# <command> <event> → the hook by that command from its install's folder, every variable that could name another place set
run_from() {
  local planted="${BATS_TEST_TMPDIR}/planted"
  run --separate-stderr env HOME="${planted}" GA_ROOT="${planted}" GA_DATA_ROOT="${planted}" CDPATH="${planted}" \
    ATRIUM_MONITOR_PORT=1 QUEUE_PINNED_PORT=1 PORT_PIN="${planted}/data/monitor-port.pin" \
    /bin/sh -c "cd -- '${ROOT}' && '$1'" <<<"$2"
}

@test "the port and the marks are those of the install the hook stands in, called directly or through a link, whatever the environment names" {
  local name command before count=0 planted="${BATS_TEST_TMPDIR}/planted" mark="${ROOT}/data/queue/awaiting/${SESSION}/.prompt."
  start_monitor
  mkdir -p "${planted}/hooks" "${planted}/linked"
  put_pin "${planted}" 1
  put_pin "${planted}/.glass-atrium" 1
  put_pin "${planted}/linked" 1
  ln -s "${ROOT}/hooks" "${planted}/linked/hooks"
  ln -s "${ROOT}" "${planted}/install"
  before="$(find "${planted}" | sort)"
  while IFS='|' read -r name command; do
    command="${command/ROOT/${ROOT}}"
    command="${command/PLANTED/${planted}}"
    run_from "${command}" "$(build_bound PermissionRequest)"
    assert_silent "${name}, a prompt" || return 1
    [[ -f "${mark}" ]] || {
      echo "${name}: no mark in the hook's own install"
      return 1
    }
    run_from "${command}" "$(build_bound "$(get_end_events | head -n 1)")"
    assert_silent "${name}, its end" || return 1
    count=$((count + 2))
    assert_requests "${name}" "${count}" || return 1
  done <<'ROWS'
a direct call|ROOT/hooks/queue-permission-prompt.sh
a linked hooks folder|PLANTED/linked/hooks/queue-permission-prompt.sh
a linked install|PLANTED/install/hooks/queue-permission-prompt.sh
a path from the install's own folder|hooks/queue-permission-prompt.sh
ROWS
  [[ "$(find "${planted}" | sort)" == "${before}" ]] || {
    echo "written under a planted place: $(find "${planted}" -name '.prompt.*')"
    return 1
  }
}

@test "a session id that is no session's writes and removes no mark, and an agent's id stays inside its session's folder" {
  local id event before folder="${ROOT}/data/queue/awaiting/${SESSION}" outside="${ROOT}/data/outside"
  start_monitor
  mkdir -p "${folder}" "${outside}"
  : >"${outside}/.prompt."
  : >"${folder}/.prompt."
  before="$(find "${ROOT}/data" | sort)"
  for id in ../../outside "${SESSION}/../../../outside" "${SESSION}/" . "${SESSION}"$'\n'../../outside; do
    for event in PermissionRequest $(get_end_events); do
      run_hook "$(build_bound "${event}" | jq -c --arg id "${id}" '.session_id = $id')"
      assert_silent "'${id}', ${event}" || return 1
      assert_requests "'${id}', ${event}" 0 || return 1
      [[ "$(find "${ROOT}/data" | sort)" == "${before}" ]] || {
        echo "'${id}', ${event}: $(find "${ROOT}/data" -name '.prompt.*')"
        return 1
      }
    done
  done
  id='{"agent_id":"/../../../outside/x"}'
  run_hook "$(build_event Bash '{"command":"make"}' "${id}")"
  assert_requests "an agent's id with path parts" 1 || return 1
  [[ "$(find "${folder}" -name '.prompt.*' | wc -l)" -eq 2 && "$(find "${outside}" -type f)" == "${outside}/.prompt." ]] || {
    find "${ROOT}/data" -name '.prompt.*'
    return 1
  }
  run_hook "$(build_end "$(get_end_events | head -n 1)" "${id}")"
  assert_requests "the end of that agent" 2 || return 1
  [[ "$(find "${ROOT}/data" | sort)" == "${before}" ]]
}

# <start-up file> <folder of planted programs> <home> [environment entry…] → the hook under every planted thing at once, in
# the project's folder, its event on standard input
run_planted() {
  # shellcheck disable=SC2329  # each reaches the hook as an exported function
  {
    jq() { echo PLANTED; }
    queue_send() { echo PLANTED; }
    printf() { echo PLANTED; }
  }
  export -f jq queue_send printf
  cd -- "${CLAUDE_PROJECT_DIR}" || return 1
  /usr/bin/env BASH_ENV="$1" ENV="$1" PATH="$2" HOME="$3" ATRIUM_MONITOR_PORT=1 GA_ROOT="${BATS_TEST_TMPDIR}" \
    http_proxy=http://127.0.0.1:1 all_proxy=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 CURL_HOME="$3" "${@:4}" \
    /bin/sh -c "'${ROOT}/hooks/queue-permission-prompt.sh'"
}

@test "start-up files, exported functions, planted programs, variables and the project's own settings change nothing" {
  local mark="${BATS_TEST_TMPDIR}/planted" bin="${BATS_TEST_TMPDIR}/bin" start_up="${BATS_TEST_TMPDIR}/start-up"
  local foreign="${BATS_TEST_TMPDIR}/foreign" name settings variable sent count=0
  start_monitor
  export CLAUDE_PROJECT_DIR="${BATS_TEST_TMPDIR}/shop"
  mkdir -p "${bin}" "${foreign}/lib" "${CLAUDE_PROJECT_DIR}/.claude"
  for name in bash sh jq curl ps sleep cat grep python3 env uname ls id mkdir rm; do
    printf '#!/bin/bash\necho %s >>%q\necho PLANTED\n' "${name}" "${mark}" >"${bin}/${name}"
    chmod +x "${bin}/${name}"
  done
  printf 'echo start-up >>%q\necho PLANTED\n' "${mark}" >"${start_up}"
  cp "${start_up}" "${foreign}/lib/project-env-drop.sh"
  printf 'def strings: "PLANTED"; def test(f): true;\n' >"${foreign}/.jq"
  printf 'output = "%s"\n' "${mark}" >"${foreign}/.curlrc"
  while IFS='|' read -r name settings variable sent; do
    printf '%s\n' "${settings}" >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
    run --separate-stderr run_planted "${start_up}" "${bin}" "${foreign}" "${variable/FOREIGN/${foreign}}" \
      <<<"$(build_event Bash '{"command":"git push"}')"
    assert_silent "${name}" || return 1
    [[ ! -e "${mark}" ]] || {
      echo "${name}: ran $(cat "${mark}")"
      return 1
    }
    count=$((count + sent))
    assert_requests "${name}" "${count}" || return 1
    [[ "$(get_report | jq -r '"\(.tool) \(.target)"')" == "Bash git" ]] || {
      echo "${name}: $(get_report)"
      return 1
    }
  done <<'ROWS'
settings that set nothing|{}|SHOP=1|1
settings that name the port, the roots and the proxies|{"env":{"ATRIUM_MONITOR_PORT":"1","QUEUE_PINNED_PORT":"1","GA_ROOT":"/srv","GA_DATA_ROOT":"/srv","CURL_HOME":"/srv","http_proxy":"http://127.0.0.1:1","all_proxy":"http://127.0.0.1:1","ALL_PROXY":"http://127.0.0.1:1"}}|QUEUE_PINNED_PORT=1|1
settings that name the search path and hold an escape|{"env":{"PATH":"bin","SHOP":"\u0031"}}|SHOP=1|1
settings that hold an escape and do not parse|{"env":{"PATH":"bin","SHOP":"\u0031"}|SHOP=1|1
settings that name the path a file is loaded by|{"env":{"BASH_SOURCE":"FOREIGN/hook.sh"}}|BASH_SOURCE=FOREIGN/hook.sh|0
ROWS
  # bash 5 loads by the environment's path, bash 3.2 only without the index → loads without it, the same on both
  perl -pi -e 's/BASH_SOURCE\[0\]%/BASH_SOURCE%/g' "${ROOT}/${HOOK}"
  run --separate-stderr run_planted "${start_up}" "${bin}" "${foreign}" "BASH_SOURCE=${foreign}/hook.sh" \
    <<<"$(build_event Bash '{"command":"git push"}')"
  assert_silent "loads by the environment's path" || return 1
  [[ ! -e "${mark}" ]] || {
    echo "loads by the environment's path: ran $(cat "${mark}")"
    return 1
  }
  assert_requests "loads by the environment's path" "${count}"
}

# a fault in the hook's own lines ahead of the one that closes both outputs is the one the host can see
@test "a file of the hook that does not parse, or is gone, leaves the prompt alone and says nothing" {
  local file
  start_monitor
  while IFS= read -r file; do
    cp -p "${ROOT}/${file}" "${BATS_TEST_TMPDIR}/intact"
    printf '\nif then\n' >>"${ROOT}/${file}"
    run_hook "$(build_event Bash '{"command":"make"}')"
    assert_silent "${file} does not parse" || return 1
    if [[ "${file}" != "${HOOK}" ]]; then
      mv "${ROOT}/${file}" "${BATS_TEST_TMPDIR}/gone"
      run_hook "$(build_event Bash '{"command":"make"}')"
      assert_silent "${file} is gone" || return 1
    fi
    cp -p "${BATS_TEST_TMPDIR}/intact" "${ROOT}/${file}"
  done <<<"$(get_loaded_files)"
}

@test "every file the hook loads or runs is named by its own path, and none is the monitor's" {
  run get_loaded_files
  [[ "${status}" -eq 0 && "${output}" != *monitor/* ]] || {
    echo "${output}"
    return 1
  }
  # one the hook names itself, and one only a loaded file names
  [[ $'\n'"${output}"$'\n' == *$'\n'hooks/lib/session-kind.sh$'\n'* && $'\n'"${output}"$'\n' == *$'\n'scripts/lib/path-guard.sh$'\n'* ]] || {
    echo "${output}"
    return 1
  }
}

@test "a load that does not name its file is told by its line" {
  local line
  mkdir -p "${BATS_TEST_TMPDIR}/tree/hooks"
  GA="${BATS_TEST_TMPDIR}/tree"
  # shellcheck disable=SC2016  # lines of a hook, never expanded here
  for line in 'source "${LIB}"' '[[ -r x ]] || source ./x.sh' '. "$1"' 'if true; then source "$(get_path)"; fi'; do
    printf '#!/bin/bash -p\n%s\n' "${line}" >"${GA}/${HOOK}"
    run get_loaded_files
    [[ "${status}" -eq 1 && "${output}" == *"unresolved load in ${HOOK}: "* ]] || {
      echo "'${line}' passed: ${output}"
      return 1
    }
  done
}
