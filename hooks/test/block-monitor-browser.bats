#!/usr/bin/env bats
# block-monitor-browser.sh — PreToolUse(mcp__…): a call of a tool server that names the monitor's page → refused (exit 2),
# and so is a call without a verdict.
#
# Run via: bats hooks/test/block-monitor-browser.bats
# Hermetic: made-up ports and made-up inputs; no request is sent.
bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
HOOK_SH="${GA}/hooks/block-monitor-browser.sh"
# the recorded port of these tests, and another one
PORT=4823
OTHER_PORT=4999
# what the hook runs besides python3 and jq
TOOLS=(bash cat grep basename tr sed env mktemp dirname date mkdir stat id sort awk readlink tail cut)

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  source "${BATS_TEST_DIRNAME}/lib/no-python3.bash"
  mkdir -p "${BATS_TEST_TMPDIR}/home" "${BATS_TEST_TMPDIR}/cwd" "${BATS_TEST_TMPDIR}/data/data"
  cd "${BATS_TEST_TMPDIR}/cwd" || return 1
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data"
  export ATRIUM_MONITOR_ENV="${BATS_TEST_TMPDIR}/monitor.env" ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/config.toml"
  unset -v ATRIUM_MONITOR_PORT CLAUDE_PROJECT_DIR GA_ROOT GA_HOOK_FIELD_SNAPSHOT
  LOG="${GA_DATA_ROOT}/logs/block-monitor-browser.log"
  record_port "${PORT}"
}

# The port as install and update record it.
record_port() {
  printf '%s\n' "$1" >"${GA_DATA_ROOT}/data/monitor-port.pin"
  chmod 600 "${GA_DATA_ROOT}/data/monitor-port.pin"
}

# <tool> <input JSON> [agent id] → the envelope of the call
get_envelope() {
  jq -cn --arg tool "$1" --argjson input "$2" --arg agent "${3:-}" \
    '{session_id: "s1", cwd: "/", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: $tool,
      tool_input: $input, tool_use_id: "t1"} + (if $agent == "" then {} else {agent_id: $agent, agent_type: "a"} end)'
}

run_call() {
  run --separate-stderr "${HOOK_SH}" <<<"$(get_envelope "$@")"
}

# <row name> <refusal row> → whether the last run ended in that refusal
check_refusal() {
  [[ "${status}" -eq 2 && "$(jq -r '.context.row' <<<"${stderr}")" == "$2" ]] || {
    echo "$1: expected a refusal of row $2, got status ${status}: ${stderr}"
    return 1
  }
}

# <row name> <refusal row> <tool> <input JSON>
refused() {
  run_call "$3" "$4"
  check_refusal "$1" "$2"
}

# <row name> <tool> <input JSON>
passed() {
  run_call "$2" "$3"
  [[ "${status}" -eq 0 && -z "${output}${stderr}" ]] || {
    echo "$1: expected a silent pass, got status ${status}: ${output}${stderr}"
    return 1
  }
}

# <text> → the input of a tool that opens an address
get_url_input() {
  jq -cn --arg url "$1" '{url: $url}'
}

# ---------------------------------------------------------------- the reader

@test "the live port behind any host names the page, however the address is written" {
  local address
  local addresses=(
    "http://localhost:${PORT}"
    "http://127.0.0.1:${PORT}/#/queue"
    "https://user:word@some-mac.local.:${PORT}/x?y=1"
    "localhost:${PORT}"
    "any.name.example:${PORT}/"
    "[::1]:${PORT}"
    "http://[0:0:0:0:0:0:0:1]:${PORT}/"
    "http://localhost:0${PORT}/"
    "http://2130706433:000${PORT}"
    "http:\\\\localhost:${PORT}\\x"
    "HTTP://LOCALHOST:${PORT}"
    $'http://localhost:48\t23/'
    $'http://local\nhost\r:4\n823/'
    "view-source:http://localhost:${PORT}/"
    "https://example.com/?to=http%3A%2F%2Flocalhost%3A${PORT}%2F"
    "see http://localhost:${PORT}, then go on"
    $'http://localhost:4823\n5 rows'
  )
  for address in "${addresses[@]}"; do
    refused "$(printf '%q' "${address}")" browser-tool mcp__browser__navigate "$(get_url_input "${address}")" || return 1
  done
}

@test "a bare number, a longer number and any other port do not name the page" {
  local text
  local texts=(
    "${PORT}"
    "row ${PORT} of the list"
    "http://localhost:${PORT}7/"
    "http://localhost:1${PORT}/"
    "http://localhost:${OTHER_PORT}/"
    "http://localhost/${PORT}"
    "https://example.com/"
    "at 48:23"
  )
  for text in "${texts[@]}"; do
    passed "${text}" mcp__browser__navigate "$(get_url_input "${text}")" || return 1
  done
}

@test "the recorded port and the one the resolver gives both count" {
  export ATRIUM_MONITOR_PORT="${OTHER_PORT}"
  refused "recorded" browser-tool mcp__browser__navigate "$(get_url_input "http://localhost:${PORT}/")" || return 1
  refused "from the environment" browser-tool mcp__browser__navigate "$(get_url_input "http://localhost:${OTHER_PORT}/")" || return 1
  export ATRIUM_MONITOR_PORT=no-port
  refused "recorded, beside an environment value that is no port" browser-tool \
    mcp__browser__navigate "$(get_url_input "http://localhost:${PORT}/")" || return 1
  unset -v ATRIUM_MONITOR_PORT
  printf 'ATRIUM_MONITOR_PORT=%s\n' "${OTHER_PORT}" >"${ATRIUM_MONITOR_ENV}"
  refused "from the rendered file" browser-tool mcp__browser__navigate "$(get_url_input "http://localhost:${OTHER_PORT}/")"
}

@test "without a record the shipped default port counts" {
  mv -- "${GA_DATA_ROOT}/data/monitor-port.pin" "${BATS_TEST_TMPDIR}/pin.away"
  local default
  default="$(sed -n 's/^HOOK_DEFAULT_MONITOR_PORT=\([0-9]*\)$/\1/p' "${GA}/hooks/hook-utils.sh")"
  [[ -n "${default}" ]] || { echo "the default port was not found"; return 1; }
  refused "default" browser-tool mcp__browser__navigate "$(get_url_input "http://any.name:${default}/")" || return 1
  passed "the port of the other tests" mcp__browser__navigate "$(get_url_input "http://any.name:${PORT}/")"
}

@test "the remote listener's port counts, from the configuration and from the rendered file" {
  printf '[remote_access]\nenabled = true\nport = 5111 # Wi-Fi\n' >"${ATRIUM_CONFIG_TOML}"
  printf 'ATRIUM_REMOTE_PORT=5222\n' >"${ATRIUM_MONITOR_ENV}"
  local port
  for port in 5111 5222 "${PORT}"; do
    refused "${port}" browser-tool mcp__browser__navigate "$(get_url_input "https://192.168.0.9:${port}/")" || return 1
  done
  passed "a port no file names" mcp__browser__navigate "$(get_url_input "https://192.168.0.9:5333/")"
}

# ---------------------------------------------------------------- browser tools

@test "a browser tool's call is refused when any part of its input names the page, and passes with any other address" {
  local row name input
  # PLACE stands for the address
  local rows=(
    'opening={"url":"PLACE"}'
    'a script={"function":"() => { location.href = \"PLACE\"; }"}'
    'a form={"fields":[{"name":"to","type":"textbox","value":"PLACE"}]}'
    'a batch of steps={"actions":[{"action":"wait","ms":1},{"action":"go","args":{"targets":["about:blank","PLACE"]}}]}'
    'a key={"tabs":{"PLACE":{"active":true}}}'
  )
  for row in "${rows[@]}"; do
    name="${row%%=*}"
    input="${row#*=}"
    refused "${name}" browser-tool mcp__browser__run "${input//PLACE/http://localhost:${PORT}/x}" || return 1
    passed "${name}, another address" mcp__browser__run "${input//PLACE/https://example.com/x}" || return 1
    passed "${name}, another port" mcp__browser__run "${input//PLACE/http://localhost:${OTHER_PORT}/x}" || return 1
  done
}

@test "a tool counts as a browser tool by its server's name or its own, in any letter case" {
  local tool input
  input="$(jq -cn --arg text "first http://localhost:${PORT}/ then more" '{text: $text}')"
  local tools=(
    mcp__my-browser__open
    mcp__tools__browser_navigate
    mcp__claude-in-chrome__navigate
    mcp__playwright__run
    mcp__plugin_web_Playwright__run
    mcp__puppeteer__evaluate
    mcp__webdriver__get
    mcp__devtools__evaluate
    mcp__Site_Preview__eval
    mcp__computer-use__type
  )
  for tool in "${tools[@]}"; do
    refused "${tool}" browser-tool "${tool}" "${input}" || return 1
  done
  passed "a writing tool" mcp__notes__write "${input}"
}

@test "the refusal names its row and the tool, never the address or the input" {
  run_call mcp__browser__navigate "{\"url\":\"http://localhost:${PORT}/private-part\"}"
  jq -e '.severity == "block" and .context == {row: "browser-tool", tool: "mcp__browser__navigate"}
    and (.message | startswith("Monitor page blocked: ")) and (.suggestion | startswith("The owner acts on that page."))' \
    <<<"${stderr}" >/dev/null || { echo "refusal: ${stderr}"; return 1; }
  [[ "${stderr}" != *"${PORT}"* && "${stderr}" != *private-part* && -z "${output}" ]]
}

# ---------------------------------------------------------------- every other tool of a tool server

@test "another tool is refused a value that is nothing but the page's address" {
  local row
  # "target" is no address key (lib/monitor_page.py → ADDRESS_KEY)
  local rows=(
    "an address={\"target\":\"http://localhost:${PORT}/docs/1?x=2#y\"}"
    "without http={\"target\":\"localhost:${PORT}\"}"
    "one slash too many={\"target\":\"http:///localhost:${PORT}/\"}"
    "no slash={\"target\":\"http:localhost:${PORT}\"}"
    "slashes and no scheme={\"target\":\"//localhost:${PORT}/\"}"
    "the same digits in its user part={\"target\":\"http://x:${PORT}@localhost:${PORT}/\"}"
    "the same digits in its host={\"target\":\"http://[fe80:${PORT}::1]:${PORT}/\"}"
    "one scheme inside another={\"target\":\"view-source:http://localhost:${PORT}/\"}"
    "marks around it={\"target\":\"<http://localhost:${PORT}/>\"}"
    "blanks around it={\"target\":\"  http://localhost:${PORT}/ \\n\"}"
    "a tab inside it={\"target\":\"http://localhost:48\\t23/\"}"
    "a line feed inside it={\"target\":\"http://localhost:48\\n23/\"}"
    "a carriage return inside it={\"target\":\"http://localhost:48\\r23/\"}"
    "a line feed in its scheme={\"target\":\"ht\\ntp://localhost:${PORT}/\"}"
    "a line feed in its host={\"target\":\"http://local\\nhost:${PORT}/\"}"
    "a line feed behind the same digits in its user part={\"target\":\"http://x:${PORT}\\n@localhost:${PORT}/\"}"
    "a line feed before its fragment={\"target\":\"http://localhost:${PORT}/\\n#/queue\"}"
    "a line feed inside its marks={\"target\":\"<\\nhttp://localhost:${PORT}/\\n>\"}"
    "a line feed between two schemes={\"target\":\"view-source:\\nhttp://localhost:${PORT}/\"}"
    "a line feed inside its path={\"target\":\"http://localhost:${PORT}/do\\ncs/12\"}"
    "a carriage return inside its path={\"target\":\"http://localhost:${PORT}/do\\rcs/12\"}"
    "a line feed inside its fragment={\"target\":\"http://localhost:${PORT}/#/que\\nue\"}"
    "a carriage return inside its fragment={\"target\":\"http://localhost:${PORT}/#/que\\rue\"}"
    "another web address on the next line={\"target\":\"http://localhost:${PORT}/\\nhttps://example.com/\"}"
    "two links={\"target\":\"http://localhost:${PORT}/docs/12\\nhttp://localhost:${PORT}/docs/123\"}"
    "a link and a word={\"target\":\"http://localhost:${PORT}/docs/12\\nDone\"}"
    "a word on the line behind its port={\"target\":\"http://localhost:${PORT}\\nDone\"}"
    "a digit on the line behind its port={\"target\":\"http://localhost:${PORT}\\n5\"}"
    "a tab in its long form={\"target\":\"http://localhost:48\\u000923/\"}"
    "digits in their long form={\"target\":\"http://localhost:\\u0034823/\"}"
    "a nested value={\"pages\":[{\"at\":{\"href\":\"http://localhost:${PORT}/\"}}]}"
    "a backslash in its user part={\"target\":\"http://x\\\\@localhost:${PORT}/\"}"
    "a backslash in its user part, no scheme={\"target\":\"x\\\\y@localhost:${PORT}\"}"
    "a backslash behind its port={\"target\":\"http://localhost:${PORT}\\\\@example.com/\"}"
  )
  for row in "${rows[@]}"; do
    # the envelope is written by hand: jq would shorten the long forms
    run --separate-stderr "${HOOK_SH}" <<<"{\"tool_name\":\"mcp__pages__fetch\",\"tool_input\":${row#*=}}"
    check_refusal "${row%%=*}" bare-address || return 1
  done
}

@test "an address handed to another tool is judged against the page's address" {
  local page="http://localhost:${PORT}" key text row
  text="${page}/?q=two words"
  for key in url uri href link src address targetUrl image_URLs; do
    refused "${key}" bare-address mcp__pages__fetch "$(jq -cn --arg key "${key}" --arg text "${text}" '{($key): $text}')" || return 1
  done
  refused "a list" bare-address mcp__pages__fetch "$(jq -cn --arg text "${text}" '{urls: ["https://example.com/", $text]}')" || return 1
  refused "an object" bare-address mcp__pages__fetch "$(jq -cn --arg text "${text}" '{url: {raw: $text}}')" || return 1
  passed "a text" mcp__pages__fetch "$(jq -cn --arg text "${text}" '{url: "https://example.com/", body: $text}')" || return 1
  local begins=(
    "${page} and more"
    "<${page}/> and more"
    "http://two words@localhost:${PORT}/"
    "${page}/"$'\u00a0'"more"
    "URL: ${page}/"
    "<URL: ${page}>"
    "URL: localhost:${PORT}"
    # a host of that name, not a label
    "url:${PORT}"
  )
  for row in "${begins[@]}"; do
    refused "${row}" bare-address mcp__pages__fetch "$(get_url_input "${row}")" || return 1
  done
  local begins_otherwise=(
    "see ${page}/ for more"
    "see localhost:${PORT}"
    "Report"$'\n'"${page}/ and more"
    "https://example.com/?q=two words&from=${page}/"
    "https://example.com is not localhost:${PORT}"
  )
  for row in "${begins_otherwise[@]}"; do
    passed "${row}" mcp__pages__fetch "$(get_url_input "${row}")" || return 1
  done
}

@test "a line of a name, a colon and the port is the page's address, whatever the lines around it hold" {
  local row
  # any name can be a host, so what the lines are about cannot be told from them
  local addresses=(
    "localhost:${PORT}"$'\n'"other:1"
    "first:1"$'\n'"localhost:${PORT}"$'\n'"other:2"
    "first:1"$'\n'"rows:${PORT}"$'\n'"other:2"
  )
  for row in "${addresses[@]}"; do
    refused "$(printf '%q' "${row}")" bare-address mcp__pages__write "$(jq -cn --arg text "${row}" '{text: $text}')" || return 1
  done
  local texts=(
    "first:1"$'\n'"rows: ${PORT}"$'\n'"other:2"
    "first=1"$'\n'"rows=${PORT}"$'\n'"other=2"
    "first:1"$'\n'"rows:${PORT},"$'\n'"other:2"
    "first:1"$'\n'"rows:${PORT}7"$'\n'"other:2"
    "first:1"$'\n'"${PORT}"$'\n'"other:2"
  )
  for row in "${texts[@]}"; do
    passed "$(printf '%q' "${row}")" mcp__pages__write "$(jq -cn --arg text "${row}" '{text: $text}')" || return 1
  done
}

# Processor time, not time on the clock: a busy machine changes nothing. A process over its limit ends without a verdict.
@test "the gate gives its verdict within its time limit" {
  local input="${BATS_TEST_TMPDIR}/long.json"
  jq -cn --arg port "${PORT}" '{tool_name: "mcp__pages__fetch", tool_input: {target: ("http://x:" + ("0\n" * 300000) + $port)}}' >"${input}"
  run --separate-stderr bash -c 'ulimit -t 10 && exec "$1" <"$2"' _ "${HOOK_SH}" "${input}"
  check_refusal "a long value" bare-address
}

@test "a tool that writes is not mistaken for one that opens the page" {
  local link="http://localhost:${PORT}/docs/12" server row
  local rows=(
    "a named link=[report](${link})"
    "a labelled link=Übersicht:${link}"
    "a word and a link=Report"$'\n'"${link}"
    "a heading and a link=Report:"$'\r\n\r\n'"${link}"
    "a heading and two links=Report"$'\n'"${link}"$'\n'"${link}3"
  )
  for row in "${rows[@]}"; do
    passed "${row%%=*}" mcp__tracker__addComment "$(jq -cn --arg text "${row#*=}" '{body: $text}')" || return 1
  done
  passed "a document" mcp__docs__create "$(jq -cn --arg text "# Report"$'\n'"See ${link} for the figures." '{title: "Report", body: $text}')" || return 1
  passed "a ticket" mcp__tracker__createIssue "$(jq -cn --arg text "The page [document](${link}) holds it." '{fields: {description: $text}}')" || return 1
  passed "a link on another site" mcp__docs__create "$(get_url_input "https://example.com/?from=${link}")" || return 1
  # the server's name as the queue's own library has it
  server="$(sed -n 's/^readonly QUEUE_MCP_SERVER_NAME=\([a-z-]*\)$/\1/p' "${GA}/scripts/lib/queue-session.sh")"
  [[ -n "${server}" ]] || { echo "the queue server's name was not found"; return 1; }
  passed "a queue post" "mcp__${server}__post" "$(jq -cn --arg link "${link}" '{title: "Done", body: ("See " + $link), links: [{url: $link}]}')" || return 1
  refused "another server's post" bare-address mcp__atrium-queues__post "$(get_url_input "${link}")"
}

# ---------------------------------------------------------------- no verdict is a refusal

@test "an input that cannot be read as a call is refused" {
  local row
  local rows=(
    'nothing='
    'an empty object={}'
    'no JSON=tool_name mcp__notes__write'
    'cut short={"tool_name":"mcp__notes__write","tool_input":{"a":{"b":1}'
    'cut short, a browser tool={"tool_name":"mcp__browser__navigate","tool_input":{"url":"http://local'
    'a list=[{"tool_name":"mcp__notes__write","tool_input":{}}]'
    'two objects={"tool_name":"mcp__notes__write","tool_input":{}}{"tool_name":"mcp__notes__write","tool_input":{}}'
    'no tool name={"tool_input":{"a":1}}'
    'a tool name that is no text={"tool_name":["mcp__notes__write"],"tool_input":{}}'
    'no input={"tool_name":"mcp__notes__write"}'
    'an input that is text={"tool_name":"mcp__browser__navigate","tool_input":"https://example.com"}'
    'an input that is a list={"tool_name":"mcp__notes__write","tool_input":["a"]}'
    $'bytes that are no text={"tool_name":"mcp__notes__write","tool_input":{"a":"\xff http://x:4823"}}'
  )
  for row in "${rows[@]}"; do
    run --separate-stderr "${HOOK_SH}" < <(printf '%s' "${row#*=}")
    check_refusal "${row%%=*}" no-verdict || return 1
  done
}

# <PATH folder> <tool> <input JSON> → the hook with that folder as its whole PATH
run_with_tools() {
  run --separate-stderr env PATH="$1" "${BASH}" "${HOOK_SH}" <<<"$(get_envelope "$2" "$3")"
}

@test "without an interpreter a call that needs one is refused, and a plain call is not" {
  local bin
  bin="$(minimal_bin_without_python3 "${TOOLS[@]}")"
  run_with_tools "${bin}" mcp__browser__navigate '{"url":"https://example.com/"}'
  [[ "${status}" -eq 2 && "${stderr}" == *'"missing":"python3"'* ]] || { echo "browser tool: ${status} ${stderr}"; return 1; }
  run_with_tools "${bin}" mcp__notes__write "$(get_url_input "http://localhost:${PORT}/")"
  [[ "${status}" -eq 2 ]] || { echo "bare address: ${status} ${stderr}"; return 1; }
  run_with_tools "${bin}" mcp__notes__write '{"text":"plain"}'
  [[ "${status}" -eq 2 ]] || { echo "no interpreter and no jq: ${status} ${stderr}"; return 1; }
  bin="$(minimal_bin_without_python3 "${TOOLS[@]}" jq)"
  run_with_tools "${bin}" mcp__notes__write '{"text":"plain"}'
  [[ "${status}" -eq 0 ]] || { echo "a plain call, jq there: ${status} ${stderr}"; return 1; }
}

# A copy of what the hook and the dispatcher load, with one file broken by the caller.
put_install_copy() {
  COPY="${BATS_TEST_TMPDIR}/copy"
  mkdir -p "${COPY}/hooks" "${COPY}/scripts" "${COPY}/lib"
  cp "${GA}"/hooks/*.sh "${GA}"/hooks/*.py "${COPY}/hooks/"
  cp -R "${GA}/hooks/lib" "${COPY}/hooks/lib"
  cp -R "${GA}/scripts/lib" "${COPY}/scripts/lib"
  cp "${GA}/lib/ga-env.sh" "${COPY}/lib/"
}

@test "a fault inside the hook is a refusal that gives its reason" {
  local row file text call
  # "-" takes the file away
  local rows=(
    'no reader=hooks/lib/monitor_page.py=-'
    'a reader that fails=hooks/lib/monitor_page.py=import sys; sys.exit(1)'
    'a reader that says nothing=hooks/lib/monitor_page.py=pass'
    'a reader with another answer=hooks/lib/monitor_page.py=print("browser maybe mcp__browser__navigate main")'
    'a library that does not parse=hooks/lib/monitor-page.sh=if then'
    'a library without its function=hooks/lib/monitor-page.sh=:'
    'a function that fails=hooks/lib/monitor-page.sh=hook_get_page_ports() { return 1; }'
    'a function that fails with the status of a refusal=hooks/lib/monitor-page.sh=hook_get_page_ports() { return 2; }'
    'a function that gives no port=hooks/lib/monitor-page.sh=hook_get_page_ports() { :; }'
    'a shared library that does not parse=hooks/hook-utils.sh=if then'
    'a shared library that ends the shell=hooks/hook-utils.sh=exit 1'
  )
  call="$(get_envelope mcp__browser__navigate '{"url":"https://example.com/"}')"
  put_install_copy
  for row in "${rows[@]}"; do
    file="${row#*=}"
    text="${file#*=}"
    file="${file%%=*}"
    if [[ "${text}" == - ]]; then
      mv -- "${COPY}/${file}" "${BATS_TEST_TMPDIR}/taken-away"
    else
      printf '%s\n' "${text}" >"${COPY}/${file}"
    fi
    run --separate-stderr "${COPY}/hooks/block-monitor-browser.sh" <<<"${call}"
    [[ "${status}" -eq 2 ]] || { echo "${row%%=*}: status ${status}: ${stderr}"; return 1; }
    # the reason is written by the shared library
    [[ "${file}" == hooks/hook-utils.sh || "${stderr}" == *'"row":"no-verdict"'* ]] || { echo "${row%%=*}: no reason: ${stderr}"; return 1; }
    cp "${GA}/${file}" "${COPY}/${file}"
  done
  run --separate-stderr "${COPY}/hooks/block-monitor-browser.sh" <<<"${call}"
  [[ "${status}" -eq 0 ]] || { echo "the copy without a fault: status ${status}: ${stderr}"; return 1; }
}

@test "under the dispatcher a refusal, an unreadable input, a missing interpreter and a fault each end the call" {
  local bin
  put_install_copy
  run --separate-stderr "${COPY}/hooks/dispatch-pretooluse.sh" <<<"$(get_envelope mcp__browser__navigate "$(get_url_input "http://localhost:${PORT}/")")"
  [[ "${status}" -eq 2 && "${stderr}" == *'"row":"browser-tool"'* ]] || { echo "refusal: ${status} ${stderr}"; return 1; }
  run --separate-stderr "${COPY}/hooks/dispatch-pretooluse.sh" <<<"$(get_envelope mcp__browser__navigate '{"url":"https://example.com/"}')"
  [[ "${status}" -eq 0 ]] || { echo "another address: ${status} ${stderr}"; return 1; }
  run --separate-stderr "${COPY}/hooks/dispatch-pretooluse.sh" <<<'{"tool_name":"mcp__browser__navigate","tool_input":"x"}'
  [[ "${status}" -eq 2 && "${stderr}" == *'"row":"no-verdict"'* ]] || { echo "unreadable: ${status} ${stderr}"; return 1; }
  bin="$(minimal_bin_without_python3 "${TOOLS[@]}" jq rm sleep ps kill mkfifo)"
  run --separate-stderr env PATH="${bin}" "${BASH}" "${COPY}/hooks/dispatch-pretooluse.sh" \
    <<<"$(get_envelope mcp__browser__navigate '{"url":"https://example.com/"}')"
  [[ "${status}" -eq 2 && "${stderr}" == *python3* ]] || { echo "no interpreter: ${status} ${stderr}"; return 1; }
  # killed outright, so the hook itself says nothing: the refusal is the dispatcher's
  printf 'kill -KILL $$\n' >"${COPY}/hooks/lib/monitor-page.sh"
  run --separate-stderr "${COPY}/hooks/dispatch-pretooluse.sh" <<<"$(get_envelope mcp__browser__navigate '{"url":"https://example.com/"}')"
  [[ "${status}" -eq 2 && "${stderr}" == *"block-monitor-browser.sh ended without a verdict"* ]] || { echo "fault: ${status} ${stderr}"; return 1; }
}

# ---------------------------------------------------------------- the log

@test "each judged call of a browser tool leaves one line with the tool, the caller and the verdict, never a value" {
  run_call mcp__browser__navigate '{"url":"https://example.com/a-value"}'
  run_call mcp__browser__navigate "{\"url\":\"http://localhost:${PORT}/a-value\"}" agent-7
  run_call mcp__notes__write '{"text":"plain a-value"}'
  run_call mcp__pages__fetch "$(get_url_input "http://localhost:${PORT}/a-value")"
  local stamp='[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z' lines
  lines="$(cat -- "${LOG}")"
  [[ "${lines}" =~ ^${stamp}\ tool=mcp__browser__navigate\ caller=main\ verdict=pass$'\n'${stamp}\ tool=mcp__browser__navigate\ caller=subagent\ verdict=refused$ ]] || {
    echo "log: ${lines}"
    return 1
  }
}

@test "a log that cannot be written changes no verdict" {
  local state
  for state in "a file where the folder would be" "a folder where the file would be"; do
    export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/${state}"
    mkdir -p "${GA_DATA_ROOT}/data"
    record_port "${PORT}"
    if [[ "${state}" == "a file"* ]]; then
      : >"${GA_DATA_ROOT}/logs"
    else
      mkdir -p "${GA_DATA_ROOT}/logs/block-monitor-browser.log"
    fi
    passed "${state}, another address" mcp__browser__navigate '{"url":"https://example.com/"}' || return 1
    refused "${state}, the page" browser-tool mcp__browser__navigate "$(get_url_input "http://localhost:${PORT}/")" || return 1
  done
}

@test "a tool name with a line end or a quote in it stays one word in the log and the refusal" {
  run_call $'mcp__browser__x\n2030 tool="y' "$(get_url_input "http://localhost:${PORT}/")"
  [[ "${status}" -eq 2 && "$(jq -r '.context.tool' <<<"${stderr}")" == mcp__browser__x_2030_tool_y ]] || { echo "${status} ${stderr}"; return 1; }
  [[ "$(grep -c '' "${LOG}")" -eq 1 ]]
}
