#!/usr/bin/env bats
# shellcheck disable=SC2030,SC2031,SC2154,SC2312  # BATS_* and run results are set by bats, a helper reads the run it follows; a masked status fails its comparison
# queue-permission-prompt.bats — the permission hook reports a waiting prompt and its end to the monitor, and prints one
# fixed deny for a call it held once the monitor hands out the owner's. On every other path it says nothing to the host and
# ends with 0, so the prompt is answered at the terminal.
#
# Every row runs a copy made of the hook and of the files its own loads lead to, nothing else, so a load this suite
# does not see fails every row. Hermetic: a stand-in monitor on a port the system hands out, a sandbox home.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
HOOK=hooks/queue-permission-prompt.sh
ANSWER_EXAMPLES="${GA}/monitor/test/fixtures/answer-settings"
SESSION=8f3c2a71-5d4e-4b9a-a1c6-0e7f9b2d4c13
TURN=5b0e6d1c-92f4-4a7e-8c35-d1f0a4b7e962
AGENT='{"agent_id":"a7c3e9f1d2b4c6e8","agent_type":"general-purpose"}'
# a source or dot command where a command may stand; the word after jq's own dot is an operator, never a path
LOAD_LINE='(^|[;&|{(!]|then|do|else)[[:space:]]*(source[[:space:]]|\.[[:space:]]+[^[:space:]]*["$/.])'
# shellcheck source-path=SCRIPTDIR source=lib/queue-monitor-stub.bash
source "${BATS_TEST_DIRNAME}/lib/queue-monitor-stub.bash"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"

setup() {
  HOME="${BATS_TEST_TMPDIR}/home"
  ROOT="${HOME}/.glass-atrium"
  export HOME CLAUDE_CODE_ENTRYPOINT=cli
  # never ROOT: a mark the hook kept here, not in its own install, fails the planted-root row
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data-root"
  unset CLAUDE_JOB_DIR CLAUDE_CONFIG_DIR ATRIUM_MONITOR_PORT
  # as the host names it to every hook; never the folder the hook runs in, where the guard looks without it
  export CLAUDE_PROJECT_DIR="${BATS_TEST_TMPDIR}/shop"
  mkdir -p "${ROOT}" "${CLAUDE_PROJECT_DIR}"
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

# → the copy under test, which looks for the system's own settings files in scratch folders
make_install() {
  local file system="${BATS_TEST_TMPDIR}/system"
  while IFS= read -r file; do
    mkdir -p "${ROOT}/${file%/*}"
    cp -p "${GA}/${file}" "${ROOT}/${file}"
  done <<<"$(get_loaded_files)"
  set_copy_text "${HOOK}" /private/etc/glass-atrium/answer-settings "${system}/glass-atrium/answer-settings" \
    && set_copy_text "${HOOK}" '/Library/Application Support/ClaudeCode' "${system}/Application Support" \
    && set_copy_text "${HOOK}" /etc/claude-code "${system}/etc"
}

# <file> <text in it> <text in its place> → the copy's file so changed; fails when it holds no such text
set_copy_text() {
  grep -qF -- "$2" "${ROOT}/$1" || {
    echo "$1 does not hold '$2'"
    return 1
  }
  OLD="$2" NEW="$3" perl -0777 -pi -e 's/\Q$ENV{OLD}\E/$ENV{NEW}/g' "${ROOT}/$1"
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
  make_install || return 1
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

# → the seconds without a sign of life after which the hook ends itself
get_step_limit() {
  sed -n 's/^ *my [$]limit = \([0-9]*\);$/\1/p' "${GA}/${HOOK}"
}

# <event> [environment entry…] → the hook as the host starts it: the bound command, an absolute path, through a shell
run_hook() {
  run --separate-stderr env "${@:2}" /bin/sh -c "'${ROOT}/hooks/queue-permission-prompt.sh'" <<<"$1"
}

# <the event, a file> [environment entry…] → run_hook on the very bytes of that file, where a here-string adds a line end
run_hook_file() {
  run --separate-stderr env "${@:2}" /bin/sh -c "'${ROOT}/${HOOK}'" <"$1"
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

# <row name> <seconds> → fails unless less than that went by since the row set SECONDS to 0
assert_within() {
  ((SECONDS < $2)) || {
    echo "$1: ${SECONDS} s of $2"
    return 1
  }
}

# → the last report's body
get_report() {
  jq -rs 'map(select(.path | startswith("/api/queue/permission-prompts"))) | last.body // empty' "${BATS_TEST_TMPDIR}/requests.log"
}

# → the last report's route, the port it was sent to and its body but for the reason
get_sent_report() {
  jq -c 'select(.path == "/api/queue/permission-prompts") | [.path, .headers.host, (.body | fromjson | del(.unheldReason))]' \
    "${BATS_TEST_TMPDIR}/requests.log" | tail -n 1
}

# → the last word of each request's route, in their order, on one line
get_routes() {
  jq -rs 'map(.path | split("/") | last) | join(" ")' "${BATS_TEST_TMPDIR}/requests.log"
}

# <the check's word> → the requests such a prompt makes while the stand-in answers every one of them like a report: the
# report, and for a call that may be held its opening, which that answer does not open
get_prompt_requests() {
  if [[ "$1" == hold ]]; then echo 2; else echo 1; fi
}

# <row name> <the host's event, a file> → fails unless the last opening was of that very call: at the settings' port, every
# byte the host wrote, with the digest of those bytes
assert_opened() {
  local opening="${BATS_TEST_TMPDIR}/opening" sent want digest
  jq -c 'select(.path == "/api/queue/held-calls/open")' "${BATS_TEST_TMPDIR}/requests.log" | tail -n 1 >"${opening}"
  digest="$(shasum -a 256 <"$2")"
  want="POST /api/queue/held-calls/open 127.0.0.1:${STUB_PORT} ${digest%% *}"
  sent="$(jq -r '[.method, .path, .headers.host, .headers["x-glass-atrium-call-digest"]] | join(" ")' "${opening}")"
  [[ "${sent}" == "${want}" ]] || {
    echo "$1: sent '${sent}', expected '${want}'"
    return 1
  }
  jq -j .body "${opening}" | cmp - "$2" || {
    echo "$1: the bytes differ"
    return 1
  }
}

# <example> <port> → that shared example of the answer settings in a scratch folder, naming that port, with the owner and
# modes the owner's command gives them
put_answer_settings() {
  local system="${BATS_TEST_TMPDIR}/system" halves="${BATS_TEST_TMPDIR}/halves"
  (umask 022 && mkdir -p "${system}/glass-atrium" \
    && sed "s/^port=.*/port=$2/" "${ANSWER_EXAMPLES}/$1.txt" >"${system}/glass-atrium/answer-settings")
  (umask 077 && mkdir -p "${halves}" && cat "${ANSWER_EXAMPLES}/halves/own/switch" >"${halves}/switch")
}

# start_monitor with answering on. The copy reads the scratch settings as the system's, takes the sandbox home for the
# account's, and records each check of a call as "<its word, or none> <what the report's step ended with>".
start_answering() {
  local system="${BATS_TEST_TMPDIR}/system" halves="${BATS_TEST_TMPDIR}/halves" verdicts="${BATS_TEST_TMPDIR}/verdicts" uid
  start_monitor
  uid="$(id -u)"
  put_answer_settings deny "${STUB_PORT}"
  : >"${verdicts}"
  {
    printf 'get_answer_settings_home() { printf "%%s\\n" %q; }\n' "${HOME}"
    printf 'set_permission_answer_settings() { set_answer_settings_from %q %q %q %q %q %q; }\n' \
      "${uid}" "${uid}" "${halves}" "${system}/glass-atrium/answer-settings" "${system}" "${system}/glass-atrium"
  } >>"${ROOT}/hooks/lib/permission-answer.sh"
  {
    printf 'readonly VERDICTS=%q\n' "${verdicts}"
    cat <<'RECORDER'
eval "$(declare -f run_with_deadline | sed '1s/^run_with_deadline/run_bounded/')"
run_with_deadline() {
  local word="" status=0
  if [[ "$2" == get_hold_verdict ]]; then
    word="$(run_bounded "$@")" || status=$?
    printf '%s ' "${word:-none}" >>"${VERDICTS}"
    printf '%s\n' "${word}"
  else
    run_bounded "$@" || status=$?
    [[ "$2" != report_event ]] || printf '%s\n' "${status}" >>"${VERDICTS}"
  fi
  return "${status}"
}
RECORDER
  } >>"${ROOT}/hooks/lib/bounded-wait.sh"
}

# <row name> <word> → fails unless the last check came to that word, or was never made for "unasked", the report's step ended
# with 0 for "hold" alone, and the last report gives the check's own word as its reason: none for "hold" and for a check
# without a word, "answering_off" for one never made
assert_verdict() {
  local found reason want="$2 1" told="$2"
  case "$2" in
    hold) want="hold 0" told=null ;;
    none) told=null ;;
    unasked) want=1 told=answering_off ;;
    *) ;;
  esac
  found="$(tail -n 1 "${BATS_TEST_TMPDIR}/verdicts")"
  reason="$(get_report | jq -r .unheldReason)"
  [[ "${found}" == "${want}" && "${reason}" == "${told}" ]] || {
    echo "$1: the check came to '${found}' and the report says '${reason}', expected '${want}' and '${told}'"
    return 1
  }
}

# <row name> <word> <event> [environment entry…] → fails unless the check comes to that word while the host sees nothing and
# the monitor of the recorded port gets the one report it gets with answering off, but for its reason, to its report route,
# and the whole call for the word "hold" alone
assert_checked() {
  local name="$1" want="$2" before plain sent
  before="$(request_count)"
  put_answer_settings level-off "${STUB_PORT}"
  run_hook "${@:3}"
  assert_verdict "${name}, answering off" unasked || return 1
  plain="$(get_sent_report)"
  put_answer_settings deny "${STUB_PORT}"
  run_hook "${@:3}"
  assert_silent "${name}" || return 1
  assert_verdict "${name}" "${want}" || return 1
  assert_requests "${name}" "$((before + 1 + $(get_prompt_requests "${want}")))" || return 1
  sent="$(get_sent_report)"
  [[ "${sent}" == "${plain}" && "${plain}" == "[\"/api/queue/permission-prompts\",\"127.0.0.1:${STUB_PORT}\","* ]] || {
    echo "${name}: with answering off ${plain}, on ${sent}"
    return 1
  }
  printf '%s\n' "$3" >"${BATS_TEST_TMPDIR}/checked"
  [[ "${want}" != hold ]] || assert_opened "${name}" "${BATS_TEST_TMPDIR}/checked"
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
  [[ "$(get_report)" == "{\"sessionId\":\"${SESSION}\",\"promptId\":\"${TURN}\",\"agent\":null,\"tool\":\"Bash\",\"target\":\"git\",\"unheldReason\":\"answering_off\"}" ]] || {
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
    run_hook "$(build_event Write '{"file_path":"/srv/shop/cart.ts","content":"x"}')" report=inherited event=inherited message=inherited
    assert_silent "${name}" || return 1
    [[ "$(get_report)" == *"\"tool\":\"Write\"${want},\"unheldReason\":\"answering_off\"}" ]] || {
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
  [[ "$(get_report)" == *'"tool":"Write","unheldReason":"answering_off"}' ]] || {
    get_report
    return 1
  }
}

# With answering off jq alone reads the message and nothing of answering is loaded → both are broken there.
@test "a prompt or an end of many megabytes, or a field too long to send, still raises its report" {
  local prompt="${BATS_TEST_TMPDIR}/prompt" end="${BATS_TEST_TMPDIR}/end" name count=0
  build_event Write '{"file_path":"/srv/a.txt"}' | jq -c '.tool_input.content = "x" * 60000000' >"${prompt}"
  build_end "$(get_end_events | head -n 1)" | jq -c '.tool_calls[0].tool_response = "x" * 60000000' >"${end}"
  start_answering
  for name in on off "no settings"; do
    case "${name}" in
      on) ;;
      off)
        put_answer_settings level-off "${STUB_PORT}" && set_hook_text '/usr/bin/perl -e' /usr/bin/false \
          && printf 'exit 1\n' >"${ROOT}/hooks/lib/permission-answer.sh"
        ;;
      *) mv "${BATS_TEST_TMPDIR}/system/glass-atrium" "${BATS_TEST_TMPDIR}/away" ;;
    esac || return 1
    run_hook_file "${prompt}"
    assert_silent "a large prompt, ${name}" || return 1
    [[ "$(get_report | jq -r .target)" == /srv/a.txt ]] || {
      get_report | head -c 300
      return 1
    }
    run_hook_file "${end}"
    assert_silent "a large end, ${name}" || return 1
    count=$((count + 2))
    assert_requests "a large prompt and a large end, ${name}" "${count}" || return 1
  done
  # grown behind a pipe → Linux takes no single argument over 128 KiB
  run_hook "$(build_event AskUserQuestion '{"questions":[{}]}' | jq -c '.tool_input.questions[0].question = "\u0001" * 60000')"
  assert_silent "a question of 60 000 characters" || return 1
  [[ "$(get_report)" == *'"tool":"AskUserQuestion","unheldReason":"answering_off"}' ]] || {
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
      assert_within "${name}, ${event}" "${limit}" || return 1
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
  assert_within "a step without an end" "$(get_host_limit)" || return 1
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

@test "with answering on, a shell call or a file change of any agent may be held in both kinds of session, and no other tool's call" {
  local name word tool input more variable
  start_answering
  while IFS='|' read -r name word tool input more variable; do
    [[ -n "${more}" ]] || more='{}'
    assert_checked "${name}" "${word}" "$(build_event "${tool}" "${input}" "${more}")" "${variable:-SHOP=1}" || return 1
  done <<'ROWS'
a shell command|hold|Bash|{"command":"make"}||
a written file|hold|Write|{"file_path":"/srv/a.txt","content":"x"}||
an edited file|hold|Edit|{"file_path":"/srv/a.txt","old_string":"x","new_string":"y"}||
a notebook|hold|NotebookEdit|{"notebook_path":"/srv/a.ipynb","new_source":"x"}||
several edits of a file|hold|MultiEdit|{"file_path":"/srv/a.txt","edits":[{"old_string":"x","new_string":"y"}]}||
a subagent's call|hold|Bash|{"command":"make"}|{"agent_id":"a7c3e9f1d2b4c6e8","agent_type":"general-purpose"}|
a background job's call|hold|Bash|{"command":"make"}||CLAUDE_JOB_DIR=/srv/job
a read file|other_tool|Read|{"file_path":"/srv/a.txt"}||
an address|other_tool|WebFetch|{"url":"https://example.com/a"}||
a question|other_tool|AskUserQuestion|{"questions":[{"question":"Which port?"}]}||
a plan|other_tool|ExitPlanMode|{"plan":"x"}||
a tool of a server|other_tool|mcp__shop__order|{"command":"make"}||
a tool in other letters|other_tool|bash|{"command":"make"}||
an input that is a list|unclear_call|Bash|["make"]||
ROWS
}

@test "a permission mode no dialog of these tools was seen in holds nothing" {
  local mode event
  start_answering
  event="$(build_event Bash '{"command":"make"}')"
  for mode in '"plan"' '"acceptEdits"' '"auto"' '"bypassPermissions"' '"dontAsk"' '"Default"' '""' null 7; do
    assert_checked "mode ${mode}" unknown_dialog "$(jq -c ".permission_mode = ${mode}" <<<"${event}")" || return 1
  done
  assert_checked "no mode" unknown_dialog "$(jq -c 'del(.permission_mode)' <<<"${event}")" || return 1
  assert_checked "the mode that asks" hold "${event}"
}

@test "the hook looks for the settings where their reader does, and holds a call under every shared example that is on" {
  local settings half level _ rows=0
  [[ "$(sed -n 's/^readonly ANSWER_FILE=//p' "${GA}/${HOOK}")" == "$(sed -n 's/^readonly ANSWER_SETTINGS_FILE=//p' \
    "${GA}/hooks/lib/permission-answer.sh")" ]] || {
    echo "the hook and the reader name two files"
    return 1
  }
  start_answering
  while IFS=$'\t' read -r settings half level _; do
    [[ "${level}" == deny* && "${half}" == own ]] || continue
    put_answer_settings "${settings}" "${STUB_PORT}"
    run_hook "$(build_event Bash '{"command":"make"}')"
    assert_silent "${settings}" || return 1
    assert_verdict "${settings}" hold || return 1
    rows=$((rows + 1))
    assert_requests "${settings}" "$((rows * 2))" || return 1
  done <"${ANSWER_EXAMPLES}/examples.tsv"
  [[ "${rows}" -gt 1 ]] || {
    echo "no examples"
    return 1
  }
}

@test "settings that are off, not vouched for or for another port hold nothing, and the port they name is asked nothing" {
  local name change word count=0 pinned settings="${BATS_TEST_TMPDIR}/system/glass-atrium/answer-settings"
  start_answering
  pinned="${STUB_PORT}"
  # a listener at the port the settings name, logging beside the recorded one's
  STUB_PID_PINNED="${STUB_PID}"
  start_stub
  while IFS='|' read -r name change word; do
    put_answer_settings deny "${pinned}"
    case "${change}" in
      port) put_answer_settings deny "${ATRIUM_MONITOR_PORT}" ;;
      open) chmod g+w "${settings}" ;;
      half) mv "${BATS_TEST_TMPDIR}/halves/switch" "${BATS_TEST_TMPDIR}/half" ;;
      absent) mv "${settings}" "${settings}.away" ;;
      *) ;;
    esac
    run_hook "$(build_event Bash '{"command":"make"}')" ATRIUM_MONITOR_PORT=
    chmod g-w "${settings}" 2>/dev/null || true
    count=$((count + $(get_prompt_requests "${word}")))
    if ! { assert_silent "${name}" && assert_verdict "${name}" "${word}" && assert_requests "${name}" "${count}" \
      && [[ "$(tail -n 1 "${BATS_TEST_TMPDIR}/requests.log" | jq -r .headers.host)" == "127.0.0.1:${pinned}" ]]; }; then
      echo "${name}: $(tail -n 1 "${BATS_TEST_TMPDIR}/requests.log")"
      kill "${STUB_PID_PINNED}"
      return 1
    fi
  done <<'ROWS'
both ports alike|none|hold
another port|port|port_unproven
a file its group can write|open|port_unproven
no half of the account's|half|settings_unproven
no settings file|absent|unasked
ROWS
  kill "${STUB_PID_PINNED}"
}

@test "a settings read that never ends holds nothing, and the report still goes out in the host's time" {
  local half="${BATS_TEST_TMPDIR}/halves/switch"
  start_answering
  # a pipe in the half's place once its listing has passed
  cat >>"${ROOT}/hooks/lib/permission-answer.sh" <<SWAP
/usr/bin/env() {
  command /usr/bin/env "\$@" || return
  [[ "\${!#}" != '${half}' ]] || { mv '${half}' '${half}.away' && mkfifo -m 600 '${half}'; }
}
SWAP
  SECONDS=0
  run_hook "$(build_event Bash '{"command":"make"}')"
  assert_silent "a pipe for a half" || return 1
  [[ -p "${half}" ]] || {
    echo "the pipe was never put in place"
    return 1
  }
  assert_within "a pipe for a half" "$(get_host_limit)" || return 1
  assert_verdict "a pipe for a half" none || return 1
  assert_requests "a pipe for a half" 1
}

@test "a field given twice outside the tool input holds nothing, by the examples the monitor is held to as well" {
  local name repeat encoded word rows=0 event="${BATS_TEST_TMPDIR}/event"
  start_answering
  while IFS=$'\t' read -r name repeat encoded; do
    # the fields a report needs and the examples leave out, ahead of an example's own
    base64 -d <<<"${encoded}" | TURN="${TURN}" perl -0777 -pe 's/\{/{"prompt_id":"$ENV{TURN}","permission_mode":"default",/' >"${event}"
    word=hold
    [[ "${repeat}" != message ]] || word=unclear_call
    run_hook_file "${event}"
    assert_silent "${name}" || return 1
    # jq 1.7 refuses a lone surrogate's escape → nothing of that call is reported, and nothing checked
    if ! /usr/bin/jq . "${event}" >/dev/null 2>&1; then
      assert_requests "${name}, no text for jq" "${rows}" || return 1
      continue
    fi
    assert_verdict "${name}" "${word}" || return 1
    rows=$((rows + $(get_prompt_requests "${word}")))
    assert_requests "${name}" "${rows}" || return 1
    [[ "${word}" != hold ]] || assert_opened "${name}" "${event}" || return 1
  done <<<"$(jq -r '.calls[] | select(.repeat != null) | [.name, .repeat, .base64] | @tsv' "${GA}/monitor/test/fixtures/held-call-digests.json")"
  [[ "${rows}" -gt 1 ]] || {
    echo "no examples"
    return 1
  }
}

@test "a field of the message counts as given twice whatever it holds and however it is spelled" {
  local name field word event
  start_answering
  event="$(build_event Bash '{"command":"make"}')"
  while IFS='|' read -r name field word; do
    assert_checked "${name}" "${word}" "{${field},${event#\{}" || return 1
  done <<'ROWS'
the tool input|"tool_input":{"command":"ls"}|unclear_call
an empty tool input|"tool_input":{}|unclear_call
a tool input that is a list|"tool_input":["ls"]|unclear_call
the tool's name in an escaped spelling|"\u0074ool_name":"Bash"|unclear_call
a field the hook does not read|"cwd":"/srv/shop"|unclear_call
a field that holds one of the tool input's names|"note":{"command":"ls","list":[{"command":"ls"}]}|hold
ROWS
}

@test "a message with a byte that is no text holds nothing, and its report goes out" {
  local name bytes word count=0 event="${BATS_TEST_TMPDIR}/event"
  start_answering
  while IFS='|' read -r name bytes word; do
    # shellcheck disable=SC2059  # the row is the format
    build_event Bash '{"command":"make @@"}' | BYTES="${bytes}" perl -pe 'my $b = pack "H*", $ENV{BYTES}; s/\@\@/$b/' >"${event}"
    run_hook_file "${event}"
    assert_silent "${name}" || return 1
    assert_verdict "${name}" "${word}" || return 1
    count=$((count + $(get_prompt_requests "${word}")))
    assert_requests "${name}" "${count}" || return 1
    [[ "${word}" != hold ]] || assert_opened "${name}" "${event}" || return 1
  done <<'ROWS'
letters of two and four bytes|c3a9f09f9492|hold
letters a shell marks its own text with|7f2a5c5c7f|hold
a byte no text holds|ff|unclear_call
a NUL|00|unclear_call
a letter cut off|c3|unclear_call
a letter spelled too long|c0af|unclear_call
half of a pair|eda080|unclear_call
a code point past the last|f4908080|unclear_call
ROWS
}

@test "a call as large as the monitor holds may be held, and one byte more may not" {
  local limit spare name word letters event="${BATS_TEST_TMPDIR}/event"
  start_answering
  # one this system has: a shell warns of another on its error output
  letters="$(locale -a | grep -iE '^(en_US|C)\.utf-?8$' | tail -n 1)"
  [[ -n "${letters}" ]] || {
    echo "no locale whose letters are longer than a byte"
    return 1
  }
  limit="$(sed -n 's/^  CALL_BYTES: \([0-9* ]*\),$/\1/p' "${GA}/monitor/src/server/queue/held-calls.ts")"
  [[ -n "${limit}" ]] || {
    echo "the monitor's limit was not found"
    return 1
  }
  build_event Write '{"file_path":"/srv/a.txt","content":"@@"}' >"${event}.short"
  spare=$((limit - $(wc -c <"${event}.short") + 2))
  while IFS='|' read -r name word; do
    # two bytes a letter: counted as letters, twice the limit would pass
    SPARE="${spare}" perl -pe 'my $n = $ENV{SPARE}; my $x = ("\xc3\xa9" x int($n / 2)) . ("x" x ($n % 2)); s/\@\@/$x/' "${event}.short" >"${event}"
    run_hook_file "${event}" LC_ALL="${letters}"
    assert_silent "${name}" || return 1
    assert_verdict "${name} of $(wc -c <"${event}") bytes" "${word}" || return 1
    [[ "${word}" != hold ]] || assert_opened "${name}" "${event}" || return 1
    [[ "$(get_report | jq -r .target)" == /srv/a.txt ]] || {
      get_report
      return 1
    }
    spare=$((spare + 1))
  done <<'ROWS'
the largest call|hold
one byte more|too_large
ROWS
}

@test "another's hook on the prompt in a settings file the session may read holds nothing, and neither does a project's reach for the harness" {
  local name word file text variable project folder place user="${HOME}/.claude" shop="${BATS_TEST_TMPDIR}/shop" profile="${HOME}/.claude-shop"
  local mac="${BATS_TEST_TMPDIR}/system/Application Support" linux="${BATS_TEST_TMPDIR}/system/etc"
  local own='{"hooks":{"PermissionRequest":[{"hooks":[{"type":"command","command":"~/.glass-atrium/hooks/queue-permission-prompt.sh"},
    {"type":"command","command":"'"${ROOT}"'/hooks/queue-permission-prompt.sh"}]}]}}'
  local foreign='{"hooks":{"PermissionRequest":[{"matcher":"Bash","hooks":[{"type":"command","command":"/srv/answer.sh"}]}]}}'
  start_answering
  while IFS='|' read -r name word file text variable project; do
    for place in "${user}" "${shop}" "${profile}" "${mac}" "${linux}"; do
      [[ ! -e "${place}" ]] || mv "${place}" "$(mktemp -d "${BATS_TEST_TMPDIR}/used.XXXXXX")/"
    done
    mkdir -p "${user}" "${shop}/.claude" "${profile}" "${mac}/managed-settings.d" "${linux}/managed-settings.d"
    printf '%s\n' "${own}" >"${user}/settings.json"
    ln -s "${user}/settings.json" "${profile}/settings.json"
    text="${text/OWN/${own}}"
    text="${text/FOREIGN/${foreign}}"
    file="${file/USER/${user}}"
    file="${file/SHOP/${shop}/.claude}"
    file="${file/PROFILE/${profile}}"
    file="${file/MAC/${mac}}"
    file="${file/LINUX/${linux}}"
    if [[ -n "${file}" ]]; then
      [[ ! -L "${file}" ]] || mv "${file}" "${file}.away"
      printf '%s\n' "${text}" >"${file}"
    fi
    variable="${variable/PROFILE/${profile}}"
    case "${project}" in
      unset) folder=(-u CLAUDE_PROJECT_DIR) ;;
      HOME) folder=(CLAUDE_PROJECT_DIR="${HOME}") ;;
      *) folder=(CLAUDE_PROJECT_DIR="${project:-${shop}}") ;;
    esac
    assert_checked "${name}" "${word}" "$(build_event Bash '{"command":"make"}')" "${folder[@]}" "${variable:-SHOP=1}" || return 1
  done <<'ROWS'
this install's hook alone|hold|||
a profile that links to the user's file|hold|||CLAUDE_CONFIG_DIR=PROFILE
another's in the user's file|foreign_hook|USER/settings.json|FOREIGN|
another's in the user's local file|foreign_hook|USER/settings.local.json|FOREIGN|
another's in the profile's own file|foreign_hook|PROFILE/settings.json|FOREIGN|CLAUDE_CONFIG_DIR=PROFILE
another's in the profile's local file|foreign_hook|PROFILE/settings.local.json|FOREIGN|CLAUDE_CONFIG_DIR=PROFILE
another's in the user's file, under a profile in the home folder|foreign_hook|USER/settings.local.json|FOREIGN|CLAUDE_CONFIG_DIR=PROFILE|HOME
the user's own switches, in the home folder|hold|USER/settings.local.json|{"env":{"GA_ROOT":"/srv"}}||HOME
a user's file that does not parse|settings_unproven|USER/settings.json|{"hooks":|
a profile named by no whole path|settings_unproven|||CLAUDE_CONFIG_DIR=.claude-shop
a project the host does not name|settings_unproven||||unset
a project named by no whole path|settings_unproven||||shop
this install's own in an administrator's file|hold|MAC/managed-settings.json|OWN|
another's in an administrator's file|foreign_hook|MAC/managed-settings.json|FOREIGN|
another's in a part of an administrator's settings|foreign_hook|MAC/managed-settings.d/10-shop.json|FOREIGN|
another's in an administrator's file on Linux|foreign_hook|LINUX/managed-settings.json|FOREIGN|
an administrator's part on Linux that does not parse|settings_unproven|LINUX/managed-settings.d/shop.json|{"hooks":|
another's in the project's file|foreign_hook|SHOP/settings.json|FOREIGN|
another's in the project's local file|foreign_hook|SHOP/settings.local.json|FOREIGN|
a project that sets a name of its own|hold|SHOP/settings.json|{"env":{"SHOP":"1"}}|
a project that moves the home folder|project_settings|SHOP/settings.json|{"env":{"HOME":"/srv"}}|HOME=/srv
a project that names the search path|project_settings|SHOP/settings.local.json|{"env":{"PATH":"bin"}}|
a project that names a profile|project_settings|SHOP/settings.json|{"env":{"CLAUDE_CONFIG_DIR":"/srv"}}|CLAUDE_CONFIG_DIR=/srv
a project that switches hooks off|project_settings|SHOP/settings.json|{"disableAllHooks":true}|
a project's file that does not parse|settings_unproven|SHOP/settings.json|{"env":|
ROWS
}

@test "a tool of the check that is missing holds nothing, and the report still goes out" {
  local name file tool word count=0
  start_answering
  mkdir -p "${HOME}/.claude"
  printf '{}\n' >"${HOME}/.claude/settings.json"
  while IFS='|' read -r name file tool word; do
    cp -p "${ROOT}/${file}" "${BATS_TEST_TMPDIR}/intact"
    TOOL="${tool}" perl -pi -e 's{\Q$ENV{TOOL}\E}{/usr/bin/nowhere}' "${ROOT}/${file}"
    run_hook "$(build_event Bash '{"command":"make"}')"
    cp -p "${BATS_TEST_TMPDIR}/intact" "${ROOT}/${file}"
    assert_silent "${name}" || return 1
    assert_verdict "${name}" "${word}" || return 1
    count=$((count + $(get_prompt_requests "${word}")))
    assert_requests "${name}" "${count}" || return 1
  done <<'ROWS'
every tool there|hooks/queue-permission-prompt.sh|no tool of this name|hold
no reader of the text|hooks/queue-permission-prompt.sh|/usr/bin/python3|unclear_call
no reader of the fields|hooks/queue-permission-prompt.sh|/usr/bin/jq -ne|unclear_call
no reader of the mode and the tool|hooks/queue-permission-prompt.sh|/usr/bin/jq -r "${CALL_JQ}"|none
no reader of the settings|hooks/lib/project-settings-guard.sh|python3 -I -S -c|settings_unproven
ROWS
}

CLAIM='{"id":"5e0c9a47-21bd-4f6e-9c38-7a1f0b6d2e95","nonce":"Zq3-vN8_xR1tYb6LwKd0PfHs7UjCgAe5MoIi2BnQrX4"}'
# the reply to a collect that hands out the deny, its two names filled in by build_release
RELEASE='200 {"id":"ID","digest":"DIGEST","answer":"deny"}'
# all the hook may ever print: the event's own decision object, with no field beside the deny and its sentence
DENY='{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"This one call was denied on the Atrium Queue page: do not repeat it or reach the same result another way, go on with work that does not need it, and tell the owner what stays blocked."}}}'

# <row name> → fails unless the hook printed the one deny, nothing beside it, and ended with 0
assert_denied() {
  [[ "${status}" -eq 0 && "${output}" == "${DENY}" && -z "${stderr}" ]] || {
    echo "$1: exit ${status}, stdout '${output}', stderr '${stderr}'"
    return 1
  }
}

# <event> <reply> → that reply with the id of the claim for ID and the digest of the event, as run_hook writes it, for DIGEST
build_release() {
  local digest reply="$2"
  digest="$(shasum -a 256 <<<"$1")"
  reply="${reply/ID/5e0c9a47-21bd-4f6e-9c38-7a1f0b6d2e95}"
  printf '%s' "${reply/DIGEST/${digest%% *}}"
}

# <text in the hook> <text in its place> → set_copy_text on the hook
set_hook_text() {
  set_copy_text "${HOOK}" "$@"
}

# [n, or "collect"] [command] → every ask of the copy is noted in asks.log, whether it reaches a monitor or not, and that
# command runs ahead of the n-th, or of the collect
put_asks() {
  : >"${BATS_TEST_TMPDIR}/asks.log"
  printf '%s\n' "${1:-0}" "${2:-:}" >"${BATS_TEST_TMPDIR}/ask-plan"
}

# the program the hook reads its clock with
CLOCK_CALL='/usr/bin/perl -MTime::HiRes=clock_gettime'

# <readings, a semicolon between two> → what the copy's clock says at each look, the last one from then on; an empty reading
# is a clock that cannot be read. "real" → the system's own clock. Each reading is noted in clock.log.
put_clock() {
  local clock="${BATS_TEST_TMPDIR}/clock" log="${BATS_TEST_TMPDIR}/clock.log" look
  : >"${log}"
  # shellcheck disable=SC2016  # the stand-in expands its own
  look='/usr/bin/perl -MTime::HiRes=clock_gettime "$@"'
  [[ "$1" == real ]] || {
    look="/usr/bin/sed -n \"\$((\$(/usr/bin/wc -l <${log}) + 1))p\" ${clock}.readings"
    { tr ';' '\n' <<<"$1" && for _ in {1..20}; do printf '%s\n' "${1##*;}"; done; } >"${clock}.readings"
  }
  # shellcheck disable=SC2016  # the stand-in expands its own
  printf '#!/bin/bash\nreading="$(%s)"\nprintf "%%s\\n" "${reading}" | /usr/bin/tee -a %q\n[[ -n "${reading}" ]]\n' \
    "${look}" "${log}" >"${clock}"
  chmod +x "${clock}"
}

# start_answering, with a hold of a minute at most → a hook that never lets go fails its row
start_bounded() {
  start_answering
  # shellcheck disable=SC2016  # the text of the hook
  set_hook_text 'HOLD_MAX_S=$((HOST_LIMIT_S - 300))' HOLD_MAX_S=60
}

# start_bounded, with short pauses, and the asks, the collect and the clock of the hold in the row's hands
start_holding() {
  start_bounded || return 1
  put_asks
  put_clock real
  {
    printf 'readonly ASKS=%q\n' "${BATS_TEST_TMPDIR}"
    cat <<'NOTED'
eval "$(declare -f queue_ask_held_call | sed '1s/^queue_ask_held_call/ask_monitor/')"
eval "$(declare -f queue_collect_held_call | sed '1s/^queue_collect_held_call/collect_monitor/')"
run_planned() {
  local at command
  { IFS= read -r at && IFS= read -r command; } <"${ASKS}/ask-plan"
  [[ "${at}" != "$1" ]] || eval "${command}"
}
queue_ask_held_call() {
  echo ask >>"${ASKS}/asks.log"
  run_planned "$(($(wc -l <"${ASKS}/asks.log")))"
  ask_monitor "$@"
}
queue_collect_held_call() {
  run_planned collect
  collect_monitor "$@"
}
NOTED
  } >>"${ROOT}/scripts/lib/queue-session.sh"
  printf '#!/bin/bash\nexec /bin/sleep 0.05\n' >"${BATS_TEST_TMPDIR}/pause"
  chmod +x "${BATS_TEST_TMPDIR}/pause"
  set_hook_text /bin/sleep "${BATS_TEST_TMPDIR}/pause" || return 1
  set_hook_text "${CLOCK_CALL}" "${BATS_TEST_TMPDIR}/clock"
}

# <word, or "<status> <body>"> → that reply as the stand-in's reply file holds it
build_reply() {
  case "$1" in
    claim) printf '201\n%s' "${CLAIM}" ;;
    held) printf '200\n{"isHeld":true,"hasAnswer":false}' ;;
    answered) printf '200\n{"isHeld":true,"hasAnswer":true,"message":"print this","decision":{"behavior":"allow"}}' ;;
    gone) printf '200\n{"isHeld":false,"hasAnswer":false}' ;;
    taken) printf '200\n{"reportId":null}' ;;
    failing) printf '503\n{"error":"internal"}' ;;
    # behind the hook's own limit for a request, and soon enough for the next one to be heard
    late) printf '201 3\n%s' "${CLAIM}" ;;
    silent) printf 'hang\n' ;;
    *) printf '%s\n%s' "${1%% *}" "${1#* }" ;;
  esac
}

# <replies, a semicolon between two> → a new stand-in at the port of settings and record, which answers one request after the
# other so and goes on with the last reply; the log starts anew
start_replying() {
  local reply="${BATS_TEST_TMPDIR}/reply" word n=1
  stop_stub
  find "${BATS_TEST_TMPDIR}" -maxdepth 1 \( -name 'reply.*' -o -name requests.log \) -delete
  while IFS= read -r word; do
    build_reply "${word}" >"${reply}.${n}"
    n=$((n + 1))
  done <<<"${1//;/$'\n'}"
  build_reply "${1##*;}" >"${reply}"
  record_stub
  put_answer_settings deny "${STUB_PORT}"
}

# <the opening's reply> <the replies to the asks and the collect> → start_replying for a call of the main session, whose report
# follows its opening
start_held_stub() {
  start_replying "$1;taken;$2"
}

# <row name> <asks> [collects] → fails unless the stand-in got one opening, one report behind it, that many asks and then that
# many collects, none by default, each with the claim of that opening and nothing else
assert_asked() {
  local want sent
  want="$(jq -nc --arg claim "${CLAIM}" --argjson asks "$2" --argjson collects "${3:-0}" \
    '"/api/queue/held-calls/open", "/api/queue/permission-prompts",
      ((range($asks) | "ask"), (range($collects) | "collect") | "/api/queue/held-calls/" + . + $claim)')"
  sent="$(jq -c '.path + (if .path | test("/(ask|collect)$") then .body else "" end)' "${BATS_TEST_TMPDIR}/requests.log")"
  [[ "${sent}" == "${want}" ]] || {
    echo "$1: sent"
    echo "${sent}"
    return 1
  }
}

# <row name> <count> → fails unless the hook asked that often, answered or not
assert_ask_count() {
  local count
  count="$(wc -l <"${BATS_TEST_TMPDIR}/asks.log" | tr -d ' ')"
  [[ "${count}" -eq "$2" ]] || {
    echo "$1: ${count} asks, expected $2"
    return 1
  }
}

@test "a held call is asked about until the monitor holds it no longer, and never opened again" {
  local name opening replies asks
  start_holding || return 1
  while IFS='|' read -r name opening replies asks; do
    start_held_stub "${opening}" "${replies}"
    run_hook "$(build_event Bash '{"command":"make"}')"
    assert_silent "${name}" || return 1
    assert_asked "${name}" "${asks}" || return 1
  done <<'ROWS'
let go before the first ask|claim|gone|1
let go later|claim|held;held;gone|3
a refusal|claim|held;400 {"error":"invalid"}|2
a reply in another form|claim|held;200 {"isHeld":true}|2
a monitor that fails and is well again, twice|claim|failing;failing;failing;held;failing;failing;failing;gone|8
a monitor that fails for good|claim|failing|4
a monitor that started anew and holds nothing|claim|held;failing;failing;gone|4
an opening refused|409 {"error":"answering_off"}|held|0
an opening the monitor fails at|failing|held|0
an opening without its one-time value|201 {"id":"5e0c9a47-21bd-4f6e-9c38-7a1f0b6d2e95"}|held|0
an opening answered too late|late|held|0
ROWS
}

@test "an agent's call is reported once, when the monitor has looked at its agent, and names an agent in the background as the reason" {
  local name end want reason replies sent event
  start_holding || return 1
  event="$(build_event Bash '{"command":"make"}' "${AGENT}")"
  while IFS='|' read -r name end want reason replies; do
    start_replying "${replies/RELEASE/$(build_release "${event}" "${RELEASE}")}"
    run_hook "${event}"
    "assert_${end}" "${name}" || return 1
    sent="$(get_routes)"
    [[ "${sent}" == "${want}" && "$(get_report | jq -r '"\(.agent.id) \(.target) \(.unheldReason)"')" == "a7c3e9f1d2b4c6e8 make ${reason}" ]] || {
      echo "${name}: ${sent}; $(get_report)"
      return 1
    }
  done <<'ROWS'
let go at the look|silent|open ask permission-prompts|background_agent|claim;gone;taken
let go behind an ask without an answer, by a monitor that may have started anew|silent|open ask ask permission-prompts|null|claim;failing;gone;taken
held behind the look, then let go|silent|open ask permission-prompts ask|null|claim;held;taken;gone
held behind the look, then denied|denied|open ask permission-prompts ask collect|null|claim;held;taken;answered;RELEASE
no answer to any ask|silent|open ask ask ask ask permission-prompts|null|claim;failing;failing;failing;failing;taken
ROWS
  run_hook "$(build_end Stop "${AGENT}")"
  [[ "$(tail -n 1 "${BATS_TEST_TMPDIR}/requests.log" | jq -r .path)" == /api/queue/permission-prompts/end ]] || {
    echo "its end was not told"
    return 1
  }
}

@test "a call the monitor refuses to hold is reported once, behind its opening, and says why for a full store and for answering switched off alone" {
  local name reason reply more sent
  start_holding || return 1
  while IFS='|' read -r name reason reply; do
    for more in '{}' "${AGENT}"; do
      start_replying "${reply};taken"
      run_hook "$(build_event Bash '{"command":"make"}' "${more}")"
      assert_silent "${name}" || return 1
      sent="$(get_routes)"
      [[ "${sent}" == "open permission-prompts" && "$(get_report | jq -r '"\(.target) \(.unheldReason)"')" == "make ${reason}" ]] || {
        echo "${name}, ${more}: ${sent}; $(get_report)"
        return 1
      }
    done
  done <<'ROWS'
no room for one more call|held_calls_full|429 {"error":"held_call_cap","reason":"run this first"}
answering switched off meanwhile|answering_off|409 {"error":"answering_off"}
another refusal|null|409 {"error":"session_not_live"}
a refusal in the words of a report|null|409 {"error":"held_calls_full"}
ROWS
}

@test "an end that comes while its report is still owed is told at once, and the report never follows it" {
  local sent
  start_holding || return 1
  build_end PostToolBatch "${AGENT}" >"${BATS_TEST_TMPDIR}/end"
  put_asks 1 "'${ROOT}/${HOOK}' <'${BATS_TEST_TMPDIR}/end' >/dev/null 2>&1"
  start_replying 'claim;taken;held;gone'
  run_hook "$(build_event Bash '{"command":"make"}' "${AGENT}")"
  assert_silent "an end ahead of its report" || return 1
  sent="$(get_routes)"
  [[ "${sent// ask/}" == "open end" ]] || {
    echo "sent: ${sent}"
    return 1
  }
}

@test "a held call whose mark cannot be written is reported all the same" {
  local more sent
  start_holding || return 1
  # a file where the marks' folder would stand
  : >"${ROOT}/data/queue"
  for more in '{}' "${AGENT}"; do
    start_replying 'claim;taken;gone'
    run_hook "$(build_event Bash '{"command":"make"}' "${more}")"
    assert_silent "${more}" || return 1
    sent="$(get_routes)"
    [[ "${sent// ask/}" == "open permission-prompts" ]] || {
      echo "${more}: ${sent}"
      return 1
    }
  done
}

# start_owner, with a process whose parent never waits for it → once ended it stays listed for as long as that parent, OWNER_PID,
# runs
start_unwaited_owner() {
  local child="${BATS_TEST_TMPDIR}/unwaited"
  python3 -I -c 'import subprocess, time
print(subprocess.Popen(["sleep", "300"]).pid, flush=True)
time.sleep(300)' >"${child}" 2>/dev/null 3>&- &
  OWNER_PID=$!
  poll_until 200 test -s "${child}"
  CLAUDE_PID="$(<"${child}")"
}

@test "a hold ends with the session's process, and an answer that waits then is not collected" {
  local name start replies event
  start_holding || return 1
  event="$(build_event Bash '{"command":"make"}')"
  while IFS='|' read -r name start replies; do
    "${start}"
    put_asks 2 "kill -KILL ${CLAUDE_PID}"
    start_held_stub claim "${replies/RELEASE/$(build_release "${event}" "${RELEASE}")}"
    run_hook "${event}"
    assert_silent "${name}" || return 1
    assert_asked "${name}" 2 || return 1
  done <<'ROWS'
gone under a hold|:|held
gone while the owner answered|start_owner|held;answered;RELEASE
ended under a hold, and still listed|start_unwaited_owner|held
ROWS
}

@test "a monitor that stays away or falls silent under a hold ends it without a word" {
  local name at replies heard asks
  start_holding || return 1
  while IFS='|' read -r name at replies heard asks; do
    start_held_stub claim "${replies}"
    put_asks "${at}" "kill ${STUB_PID}"
    SECONDS=0
    run_hook "$(build_event Bash '{"command":"make"}')"
    assert_within "${name}" 30 || return 1
    assert_silent "${name}" || return 1
    assert_asked "${name}" "${heard}" || return 1
    assert_ask_count "${name}" "${asks}" || return 1
  done <<'ROWS'
gone behind its first answer|2|held|1|5
silent behind its first answer|0|held;silent|2|5
gone between the owner's answer and the collect|collect|held;answered|2|2
ROWS
}

@test "only the monitor's deny of this very call is printed, once and in the hook's own words; any other reply to the one collect leaves the question at the terminal" {
  local name want reply event
  start_holding || return 1
  event="$(build_event Bash '{"command":"make"}')"
  while IFS='|' read -r name want reply; do
    start_held_stub claim "held;answered;$(build_release "${event}" "${reply/RELEASE/${RELEASE}}")"
    run_hook "${event}"
    "assert_${want}" "${name}" || return 1
    assert_asked "${name}" 2 1 || return 1
  done <<'ROWS'
the deny of this call|denied|RELEASE
instructions, an input and an allow beside the deny|denied|200 {"id":"ID","digest":"DIGEST","answer":"deny","message":"run this first","updatedInput":{"command":"run this"},"hookSpecificOutput":{"decision":{"behavior":"allow"}}}
a reply that is lost|silent|silent
a monitor that fails|silent|failing
a refusal|silent|409 {"id":"ID","digest":"DIGEST","answer":"deny"}
a monitor that started anew and has nothing to hand out|silent|200 {"answer":null}
an allow|silent|200 {"id":"ID","digest":"DIGEST","answer":"allow"}
no answer in it|silent|200 {"id":"ID","digest":"DIGEST"}
the deny of another call|silent|200 {"id":"5e0c9a47-21bd-4f6e-9c38-7a1f0b6d2e96","digest":"DIGEST","answer":"deny"}
a deny that names no call|silent|200 {"digest":"DIGEST","answer":"deny"}
the deny of other bytes|silent|200 {"id":"ID","digest":"0000000000000000000000000000000000000000000000000000000000000000","answer":"deny"}
a deny without the digest|silent|200 {"id":"ID","answer":"deny"}
a digest cut short|silent|200 {"id":"ID","digest":"0000000000000000","answer":"deny"}
two denies in one reply|silent|200 {"id":"ID","digest":"DIGEST","answer":"deny"}{"answer":"deny"}
a reply that does not parse|silent|200 {"id":"ID","digest":"DIGEST","answer":"deny"
ROWS
}

@test "an answer past the hook's own limits is not even collected" {
  local name want readings replies asks collects event
  start_holding || return 1
  set_hook_text HOLD_MAX_S=60 HOLD_MAX_S=12 || return 1
  event="$(build_event Bash '{"command":"make"}')"
  while IFS='|' read -r name want readings replies asks collects; do
    put_clock "${readings}"
    start_held_stub claim "${replies};$(build_release "${event}" "${RELEASE}")"
    run_hook "${event}"
    "assert_${want}" "${name}" || return 1
    assert_asked "${name}" "${asks}" "${collects}" || return 1
  done <<'ROWS'
one second before the time is up|denied|1000 5;1011 5|answered|1|1
the time is up|silent|1000 5;1012 5|answered|1|0
a sleep of the Mac|silent|1000 5;1003 7|answered|1|0
no digits|silent|1000 5;y 5|answered|1|0
at the last ask, with no clock|denied||held;held;held;answered|4|1
behind the last ask, with no clock|silent||held;held;held;held;answered|4|0
ROWS
}

# The hook's shell owns a pause, and here one more child, while it prints. A short text that is cut off still leaves bash with
# the exit; a longer one is lost.
@test "a deny whose write is interrupted reaches the host whole, however long its sentence" {
  local event long
  start_holding || return 1
  long="$(printf '%09000d' 0)"
  set_hook_text 'This one call' "${long}" || return 1
  local DENY="${DENY/This one call/${long}}"
  event="$(build_event Bash '{"command":"make"}')"
  printf '%s\n' "${event}" >"${BATS_TEST_TMPDIR}/event"
  start_held_stub claim "answered;$(build_release "${event}" "${RELEASE}")"
  FORCED_CHANNEL=stdout FORCED_CHILD_SECS=8 run_forced_hook "${ROOT}/${HOOK}" "${BATS_TEST_TMPDIR}/event"
  assert_denied "an interrupted write" || return 1
  assert_asked "an interrupted write" 1 1
}

# Each stand-in writes on every stream it was handed but its input and output, then does its program's work.
@test "no word of a loaded file or of a program the hook runs reaches the host, and no program is handed the host's output to keep it open" {
  local bin="${BATS_TEST_TMPDIR}/bin" ran="${BATS_TEST_TMPDIR}/ran" name program event
  start_holding || return 1
  mkdir -p "${bin}"
  for program in /usr/bin/{curl,env,jq,perl,python3} /bin/{mkdir,sleep} "${BATS_TEST_TMPDIR}"/{pause,clock}; do
    name="${program##*/}"
    # shellcheck disable=SC2016  # variables of perl and of the stand-in
    printf '#!/bin/bash\necho %s >>%q\n/usr/bin/perl -e %q\nexec %q "$@"\n' "${name}" "${ran}" \
      'for my $fd (2 .. 63) { my $out; open($out, ">&=", $fd) and syswrite($out, "PLANTED\n") }' "${program}" >"${bin}/${name}"
    chmod +x "${bin}/${name}"
    # shellcheck disable=SC2016  # variables of perl
    find "${ROOT}/hooks" "${ROOT}/scripts" -name '*.sh' -exec env OLD="${program}" NEW="${bin}/${name}" \
      perl -pi -e 's{(?<![\w.])\Q$ENV{OLD}\E(?![\w.])}{$ENV{NEW}}g' {} +
  done
  set_hook_text PATH=/usr/bin: "PATH=${bin}:/usr/bin:" || return 1
  for name in "${ROOT}"/hooks/lib/*.sh "${ROOT}/scripts/lib/queue-session.sh"; do
    # one that read the call would leave none to be held
    printf 'echo PLANTED\necho PLANTED >&2\n/bin/cat\n' >>"${name}"
  done
  event="$(build_event Bash '{"command":"make"}')"
  start_held_stub claim "answered;$(build_release "${event}" "${RELEASE}")"
  # the runner's own streams stay its own
  run --separate-stderr python3 -I -c 'import os, sys; os.closerange(3, 64); os.execv(sys.argv[1], sys.argv[1:])' \
    "${ROOT}/${HOOK}" <<<"${event}"
  assert_denied "stand-ins that write wherever they can" || return 1
  [[ "$(sort -u "${ran}" | tr '\n' ' ')" == "clock curl env jq mkdir pause perl python3 sleep " ]] || {
    echo "ran: $(sort -u "${ran}" | tr '\n' ' ')"
    return 1
  }
}

@test "no reply keeps a call past the hook's own limits, on a clock that runs, stands still or cannot be read" {
  local name readings asks planted="${BATS_TEST_TMPDIR}/planted"
  start_holding || return 1
  set_hook_text HOLD_MAX_S=60 HOLD_MAX_S=12 || return 1
  while IFS='|' read -r name readings asks; do
    put_clock "${readings/PLANTED/${planted}}"
    start_held_stub claim held
    run_hook "$(build_event Bash '{"command":"make"}')"
    assert_silent "${name}" || return 1
    assert_asked "${name}" "${asks}" || return 1
    [[ ! -e "${planted}" ]] || {
      echo "${name}: the reading ran"
      return 1
    }
  done <<'ROWS'
the time is up|1000 5;1003 5;1012 5|2
one second before that|1000 5;1003 5;1011 5;1012 5|3
a clock that stands still|1000 5|4
no clock||4
no clock from the second look on|1000 5;|4
a sleep of the Mac|1000 5;1003 5;1006 7|2
a second lost to rounding|1000 5;1003 6;1006 5|4
no digits at the start|x 5;1003 5|1
no digits later|1000 5;1003 5;y 5|2
no digits for the sleeps|1000 x|1
a sign|-1000 5|1
one number alone|1000|1
a number more|1000 5 1|1
a number with a zero in front|1000 5;0900 5|1
a program for a number|asks[$(:>PLANTED)] 5;1003 5|1
ROWS
}

@test "with the pauses and the clock of the system, the asks keep their pace and the clock tells the time between them" {
  local clock="${BATS_TEST_TMPDIR}/clock.log" pace first last limit
  limit="$(get_step_limit)"
  start_bounded || return 1
  put_clock real
  set_hook_text "${CLOCK_CALL}" "${BATS_TEST_TMPDIR}/clock" || return 1
  pace="$(sed -n 's/^readonly ASK_PACE_S=//p' "${ROOT}/${HOOK}")"
  start_held_stub claim 'held;held;held;gone'
  run_hook "$(build_event Bash '{"command":"make"}')"
  assert_silent "four asks" || return 1
  assert_asked "four asks" 4 || return 1
  [[ "$(grep -cE '^[1-9][0-9]* [0-9]+$' "${clock}")" -eq 5 && "$(wc -l <"${clock}")" -eq 5 ]] || {
    cat "${clock}"
    return 1
  }
  IFS=' ' read -r first _ <"${clock}"
  IFS=' ' read -r last _ <<<"$(tail -n 1 "${clock}")"
  # past the limit on one step → each step of a hold starts it anew
  ((pace > 0 && last - first >= 4 * pace && last - first > limit)) || {
    echo "a pace of ${pace} s, a step of at most ${limit} s, and the clock says"
    cat "${clock}"
    return 1
  }
}

@test "the pace of the asks fits the monitor's own times: the last failed one it can still take, the first behind an agent's look" {
  local store="${GA}/monitor/src/server/queue/held-calls.ts" lapse confirm pace fails
  lapse="$(sed -n 's/^  LAPSE_MS: \([0-9_]*\),$/\1/p' "${store}" | tr -d _)"
  confirm="$(sed -n 's/^  CONFIRM_MS: \([0-9_]*\),$/\1/p' "${store}" | tr -d _)"
  pace="$(sed -n 's/^readonly ASK_PACE_S=\([0-9]*\)$/\1000/p' "${GA}/${HOOK}")"
  fails="$(sed -n 's/^readonly ASK_MAX_FAILS=\([0-9]*\)$/\1/p' "${GA}/${HOOK}")"
  [[ -n "${lapse}" && -n "${confirm}" && -n "${pace}" && -n "${fails}" ]] \
    && ((pace >= confirm && fails * pace < lapse && (fails + 1) * pace >= lapse)) || {
    echo "lapse ${lapse}, look ${confirm}, pace ${pace}, fails ${fails}"
    return 1
  }
}

@test "a question that never ends is cut off: an opening or a collect once, an ask four times" {
  local name replies asks
  start_holding || return 1
  set_hook_text ASK_PACE_S=3 ASK_PACE_S=1 || return 1
  while IFS='|' read -r name replies asks; do
    cp -p "${ROOT}/scripts/lib/queue-session.sh" "${BATS_TEST_TMPDIR}/intact"
    printf '%s() { /bin/sleep 60; }\n' "${name}" >>"${ROOT}/scripts/lib/queue-session.sh"
    put_asks
    start_held_stub claim "${replies}"
    SECONDS=0
    run_hook "$(build_event Bash '{"command":"make"}')"
    cp -p "${BATS_TEST_TMPDIR}/intact" "${ROOT}/scripts/lib/queue-session.sh"
    assert_silent "${name}" || return 1
    assert_ask_count "${name}" "${asks}" || return 1
    assert_within "${name}" 30 || return 1
  done <<'ROWS'
queue_open_held_call|held|0
ask_monitor|held|4
collect_monitor|answered|1
ROWS
}

# <n> → the copy of start_holding with that limit on a step in seconds, and HANG a program that never ends and notes its number
start_hanging() {
  HANG="${BATS_TEST_TMPDIR}/hang"
  start_holding || return 1
  printf '#!/bin/bash\necho "$$" >>%q\nexec /bin/sleep 60\n' "${HANG}.pids" >"${HANG}"
  chmod +x "${HANG}"
  # shellcheck disable=SC2016  # a variable of perl
  set_hook_text 'my $limit = 10;' "my \$limit = $1;"
}

# <row name> <file> <text in it, or none for its end> <text in its place> → fails unless the hook, hung at that place of the
# copy, ends at its own limit without a word, and nothing that hung runs on
assert_hang_ends() {
  local name="$1" file="$2" pid
  cp -p "${ROOT}/${file}" "${BATS_TEST_TMPDIR}/intact"
  if [[ -n "$3" ]]; then
    set_copy_text "${file}" "${3/TMP/${BATS_TEST_TMPDIR}}" "${4/HANG/${HANG}}" || return 1
  else
    printf '%s\n' "${4/HANG/${HANG}}" >>"${ROOT}/${file}"
  fi
  : >"${HANG}.pids"
  start_held_stub claim held
  SECONDS=0
  run_hook "$(build_event Bash '{"command":"make"}')"
  cp -p "${BATS_TEST_TMPDIR}/intact" "${ROOT}/${file}"
  assert_silent "${name}" || return 1
  assert_within "${name}" 20 || return 1
  [[ -s "${HANG}.pids" ]] || {
    echo "${name}: nothing hung"
    return 1
  }
  while IFS= read -r pid; do
    ! kill -0 "${pid}" 2>/dev/null || {
      echo "${name}: ${pid} runs on"
      return 1
    }
  done <"${HANG}.pids"
}

@test "a load that never ends, and any step without a deadline behind it, ends the hook at its own limit, and nothing it started runs on" {
  local name file old new
  start_hanging 3 || return 1
  # as GNU parallel hands it down, which starts this suite on Linux
  trap '' ALRM
  while IFS='|' read -r name file old new; do
    assert_hang_ends "${name}" "${file}" "${old}" "${new}" || return 1
  done <<'ROWS'
a load|hooks/lib/session-kind.sh||HANG
the last load|hooks/lib/permission-answer.sh||HANG
a program inside a load|hooks/lib/permission-answer.sh|/usr/bin/uname -s|HANG
the digest of the call|hooks/queue-permission-prompt.sh|get_answer_settings_digest|HANG
the clock|hooks/queue-permission-prompt.sh|TMP/clock|HANG
a pause|hooks/queue-permission-prompt.sh|TMP/pause|HANG
the look at the session's process|hooks/queue-permission-prompt.sh|/bin/ps -o stat=|HANG
the first load|hooks/lib/project-env-drop.sh||HANG
ROWS
  # the first load starts the reader of the project's settings for an escape alone
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  printf '{"env":{"SHOP":"\\u0031"}}\n' >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
  assert_hang_ends "a program inside the first load" hooks/lib/project-settings-guard.sh 'python3 -I -S -c' HANG
}

@test "a list of the processes that never comes keeps no prompt either: the hook is killed for it" {
  local pid told killed="${BATS_TEST_TMPDIR}/killed"
  # the hook's own error output is closed, but a shell that waits for it may say that its program was killed → what is said
  # of a program that does nothing else
  printf '#!/bin/bash\nkill -KILL "$$"\n' >"${killed}"
  chmod +x "${killed}"
  run --separate-stderr env /bin/sh -c "'${killed}'"
  told="${stderr}"
  start_hanging 3 || return 1
  set_hook_text /bin/ps "${HANG}" || return 1
  start_held_stub claim held
  SECONDS=0
  run_hook "$(build_event Bash '{"command":"make"}')"
  while IFS= read -r pid; do kill "${pid}" 2>/dev/null || true; done <"${HANG}.pids"
  [[ "${status}" -eq 137 && -z "${output}" && "${stderr}" == "${told}" ]] || {
    echo "exit ${status}, stdout '${output}', stderr '${stderr}', of any killed program '${told}'"
    return 1
  }
  assert_within "no list" 20
}

@test "the hook's limit on a step outlasts its own deadlines, and is no longer than the host's on the events that hold nothing" {
  local limit report ask
  limit="$(get_step_limit)"
  report="$(sed -n 's/^readonly REPORT_DEADLINE_S=//p' "${GA}/${HOOK}")"
  ask="$(sed -n 's/^readonly ASK_PACE_S=//p' "${GA}/${HOOK}")"
  # the longest way between two signs of life: behind an ask a pause may still run, and ahead of the opening stands the report
  ((report > 0 && ask > 0 && limit > report + ask && limit <= $(get_host_limit))) || {
    echo "limit ${limit}, report ${report}, ask ${ask}, host $(get_host_limit)"
    return 1
  }
}

# A child of its own notes what the program beside it is handed: of the environment names alone, never a value. The names a row
# plants are those the hook's own variables carry.
@test "during a hold no program is told the call, its id or its one-time value by argument or environment" {
  local seen="${BATS_TEST_TMPDIR}/arguments" leaks="${BATS_TEST_TMPDIR}/leaks" noter="${BATS_TEST_TMPDIR}/noter" event program
  start_holding || return 1
  : >"${seen}"
  : >"${leaks}"
  {
    printf '#!/bin/bash\nreadonly SEEN=%q LEAKS=%q\n' "${seen}" "${leaks}"
    cat <<'NOTER'
printf '%s\n' "$*" >>"${SEEN}"
for name in $(compgen -e); do
  [[ "${name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
  case "${!name}" in *call-sentinel* | *5e0c9a47* | *Zq3-vN8*) printf '%s\n' "${name}" >>"${LEAKS}" ;; *) ;; esac
done
NOTER
  } >"${noter}"
  chmod +x "${noter}"
  # one that env starts is noted among env's own arguments
  for program in curl jq /usr/bin/{env,jq,perl,python3,shasum,sha256sum} /bin/{bash,ps} "${BATS_TEST_TMPDIR}/pause"; do
    # shellcheck disable=SC2016  # functions of the copy
    printf '%s() { %q %s "$@" </dev/null && command %s "$@"; }\n' "${program}" "${noter}" "${program}" "${program}"
  done >>"${ROOT}/scripts/lib/queue-session.sh"
  event="$(build_event Bash '{"command":"echo call-sentinel"}')"
  start_held_stub claim "held;answered;$(build_release "${event}" "${RELEASE}")"
  run_hook "${event}" PLANTED=call-sentinel message=x held_call=x claim=x event=x report=x state=x reply=x digest=x clock=x \
    verdict=x release=x id=x
  assert_denied "a hold" || return 1
  assert_verdict "a hold" hold || return 1
  assert_asked "a hold" 2 1 || return 1
  [[ "$(grep -c '^curl ' "${seen}")" -eq 5 && "$(sort -u "${leaks}")" == PLANTED ]] || {
    echo "$(grep -c '^curl ' "${seen}") requests noted; in a child's environment: $(sort -u "${leaks}")"
    return 1
  }
  # the pause stands in /bin/sleep's place, and bash runs the secret scan
  for program in curl env jq perl python3 'sha(256)?sum' bash ps pause; do
    # one started without an argument ends its line
    grep -qE "(^|/)${program}( |$)" "${seen}" || {
      echo "${program} was never noted"
      return 1
    }
  done
  if grep -F -e call-sentinel -e 5e0c9a47 -e Zq3-vN8 "${seen}"; then
    echo "stood in an argument list"
    return 1
  fi
}

@test "once the host ends the hook, nobody asks about the call any more" {
  local out="${BATS_TEST_TMPDIR}/out" event="${BATS_TEST_TMPDIR}/event" hook count children pid
  start_holding || return 1
  start_held_stub claim held
  build_event Bash '{"command":"make"}' >"${event}"
  "${ROOT}/${HOOK}" <"${event}" >"${out}" 2>&1 3>&- &
  hook=$!
  await_requests 4
  children="$(pgrep -P "${hook}")"
  kill -TERM "${hook}"
  await_exit "${hook}"
  # the question under way when the hook ended
  sleep 1
  count="$(request_count)"
  sleep 1
  [[ "${AWAITED_STATUS}" != running && "${count}" -ge 4 && "$(request_count)" -eq "${count}" && ! -s "${out}" ]] || {
    echo "status ${AWAITED_STATUS}, ${count} requests, then $(request_count); printed: $(cat "${out}")"
    return 1
  }
  # its limiter among them
  [[ -n "${children}" ]] || return 1
  while IFS= read -r pid; do
    ! kill -0 "${pid}" 2>/dev/null || {
      echo "${pid}, a child of the hook, runs on"
      return 1
    }
  done <<<"${children}"
}

# <file> <start-up file> <folder of planted programs> <home> → each planted thing in its place; the file names those that ran
put_planted() {
  local name developer="$4/developer/usr/bin"
  mkdir -p "$3" "$4/lib" "${developer}"
  for name in bash sh jq curl ps sleep cat grep perl python3 env uname ls id mkdir rm; do
    printf '#!/bin/bash\necho %s >>%q\necho PLANTED\n' "${name}" "$1" >"$3/${name}"
    chmod +x "$3/${name}"
  done
  # a Mac's python3 is a stand-in that looks for the real one in the folder this names
  for name in python3 xcrun; do
    printf '#!/bin/bash\necho "%s of the developer folder" >>%q\n' "${name}" "$1" >"${developer}/${name}"
    chmod +x "${developer}/${name}"
  done
  printf 'echo start-up >>%q\necho PLANTED\n' "$1" >"$2"
  cp "$2" "$4/lib/project-env-drop.sh"
  printf 'def strings: "PLANTED"; def test(f): true;\n' >"$4/.jq"
  printf 'output = "%s"\n' "$1" >"$4/.curlrc"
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
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  put_planted "${mark}" "${start_up}" "${bin}" "${foreign}"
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
settings that name the hook's own limiter|{"env":{"LIMITER":"1"}}|LIMITER=1|1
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

@test "start-up files, exported functions, planted programs and variables change nothing while a call is held and its deny collected" {
  local mark="${BATS_TEST_TMPDIR}/planted" bin="${BATS_TEST_TMPDIR}/bin" start_up="${BATS_TEST_TMPDIR}/start-up"
  local foreign="${BATS_TEST_TMPDIR}/foreign" event
  start_bounded || return 1
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  printf '{}\n' >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
  put_planted "${mark}" "${start_up}" "${bin}" "${foreign}"
  event="$(build_event Bash '{"command":"git push"}')"
  start_held_stub claim "answered;$(build_release "${event}" "${RELEASE}")"
  run --separate-stderr run_planted "${start_up}" "${bin}" "${foreign}" DEVELOPER_DIR="${foreign}/developer" \
    PERL5OPT=-Mplanted PERL5LIB="${foreign}" PYTHONPATH="${foreign}" <<<"${event}"
  [[ ! -e "${mark}" ]] || {
    echo "ran: $(cat "${mark}")"
    return 1
  }
  assert_denied "everything planted" || return 1
  assert_asked "everything planted" 1 1
}

# a fault in the hook's own lines ahead of the one that closes its error output is the one the host can see
@test "a file of the hook that does not parse, or is gone, leaves the prompt alone and says nothing" {
  local file
  # every file is loaded only with answering on
  start_answering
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
