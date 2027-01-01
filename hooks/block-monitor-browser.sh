#!/usr/bin/env bash
# block-monitor-browser.sh — PreToolUse(mcp__…) gate: the monitor's page is the owner's, so a call of a tool server's
# tool that names it is refused. Main session and subagents alike; no switch.
#
# Rows (the refusal names the row and the tool, never the address or the input):
#   browser-tool — a tool whose server or own name is one of BROWSER_NAMES, and any text of its input names the page
#   bare-address — any other tool, and a text of its input gives the page's address (is_page_address)
#   no-verdict   — a call this gate could not judge: an input that is no tool call, no interpreter, a fault of its own
# What names the page: the port decides, whatever host stands before it — lib/monitor-page.sh, lib/monitor_page.py.
# Whom it holds among subagents: generic and forked agents only. No typed agent of the harness holds a tool of a tool
# server (agents/*.md → tools), so a proof of that half needs a spawn of the catch-all type.
#
# Log: one line per judged call of a browser tool in LOG_FILE — time, tool, caller, verdict; never a value of the input.
# Exit codes: 0 = the call goes on · 2 = refused, the reason on stderr (channel a). No other end: see the EXIT traps.
#
# The binding (lib/ga-env.sh) carries onFailure "block": the host refuses a call whose run of this gate crashed or
# reached the host's time limit.
set -Eeuo pipefail
IFS=$'\n\t'
# Every end but a pass is a refusal, a library that does not load included.
trap 'exit 2' EXIT

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"

readonly ERROR_CODE="SEC-021"
readonly LOG_FILE="${HOOK_LOG_DIR}/block-monitor-browser.log"
readonly BROWSER_NAMES='browser|chrome|playwright|puppeteer|webdriver|devtools|preview|computer'
readonly QUEUE_TOOLS='mcp__atrium-queue__'

# <row> <tool> → the refusal of a judged call
refuse_call() {
  emit_error "${ERROR_CODE}" "block" \
    "Monitor page blocked: an agent may not open the monitor's page in a browser or act on it" \
    "The owner acts on that page. Read documents and records through the monitor's API, post a decision to the owner, or take a picture with scripts/ga-page-look.sh" \
    "{\"row\":\"$1\",\"tool\":\"$2\"}"
  trap - EXIT
  exit 2
}

# The refusal of a call without a verdict, whatever status the shell ends with: a refusal that has given its own reason
# takes this trap away first.
refuse_unjudged() {
  # shellcheck disable=SC2310  # the exit below is the refusal, whatever became of its text
  emit_error "${ERROR_CODE}" "block" "Monitor page gate: this call could not be judged, so it is refused" \
    "Retry the call; if it is refused again, ask the user to check the hook environment" '{"row":"no-verdict"}' || true
  exit 2
}
trap refuse_unjudged EXIT

# shellcheck source-path=SCRIPTDIR source=lib/monitor-page.sh
source "${BASH_SOURCE%/*}/lib/monitor-page.sh"

# <ports, one per line> → whether the call clearly passes both rows: one whole tool call, no browser name in the tool's
# name and no port in any text of the input. Spares most calls the start of the judge. Only a call read to its end is
# clear: no jq, a failed read and a cut-off input leave the answer to the judge.
is_clear_at_first_look() {
  # shellcheck disable=SC2016  # a jq program, not a shell expansion
  printf '%s\n' "${INPUT}" | jq -es --arg names "${BROWSER_NAMES}" --arg ports "$1" '
    ($ports / "\n" | map(. / "" | join("[\\t\\n\\r]*")) | join("|")) as $port
    | length == 1 and (.[0] | type == "object"
      and (.tool_name | type == "string" and (test($names; "i") | not))
      and (.tool_input | type == "object" and ([.. | strings, (objects | keys[])] | any(test($port)) | not)))
  ' >/dev/null 2>&1
}

# <verdict> <tool> <caller>. A line that cannot be written changes no verdict.
put_log_line() {
  local stamp
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || stamp=unknown-time
  mkdir -p -- "${LOG_FILE%/*}" 2>/dev/null || return 0
  (printf '%s tool=%s caller=%s verdict=%s\n' "${stamp}" "$2" "$3" "$1") 2>/dev/null >>"${LOG_FILE}" || true
}

export -n INPUT
INPUT="$(hook_read_input)"
PORTS="$(hook_get_page_ports)"

# shellcheck disable=SC2310  # predicate call: a failure in it is not clear
if is_clear_at_first_look "${PORTS}"; then
  trap - EXIT
  exit 0
fi

# gives its own reason
trap 'exit 2' EXIT
hook_require_python3 "${ERROR_CODE}" "Monitor page gate unavailable: python3 is required to read the call"
trap refuse_unjudged EXIT
# shellcheck disable=SC2086  # one argument per port
JUDGED="$(printf '%s\n' "${INPUT}" \
  | python3 -I -S "${BASH_SOURCE%/*}/lib/monitor_page.py" "${BROWSER_NAMES}" "${QUEUE_TOOLS}" ${PORTS} 2>/dev/null)"
[[ "${JUDGED}" =~ ^(browser|other)\ (pass|refused)\ ([A-Za-z0-9_-]+)\ (main|subagent)$ ]] || exit 1
readonly KIND="${BASH_REMATCH[1]}" VERDICT="${BASH_REMATCH[2]}" TOOL="${BASH_REMATCH[3]}" CALLER="${BASH_REMATCH[4]}"

if [[ "${KIND}" == browser ]]; then put_log_line "${VERDICT}" "${TOOL}" "${CALLER}"; fi
if [[ "${VERDICT}" == refused ]]; then
  if [[ "${KIND}" == browser ]]; then refuse_call browser-tool "${TOOL}"; fi
  refuse_call bare-address "${TOOL}"
fi
trap - EXIT
exit 0
