#!/bin/bash -p
# queue-permission-prompt.sh — tells the monitor that a session, or an agent inside it, waits at a permission prompt
# (PermissionRequest) and that it waits no longer (PostToolBatch, Stop, SubagentStop), so the owner's Queue page can show
# it. It takes no part in the prompt: nothing is printed and the exit is 0 whatever happens, so the question stays at the
# terminal.
# The system's own bash in its privileged mode → no start-up file and no function of the environment runs in it.

set -Eeuo pipefail
IFS=$'\n\t'
# also for a library that is gone or does not parse, which ends bash 3.2 past any `||`
trap 'exit 0' EXIT
# nothing a loaded file or a helper prints reaches the host
exec >/dev/null 2>&1
# the loaded files name their tools bare → the system's folders alone; no home → no start-up file of a tool
export PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=/var/empty

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# BASH_SOURCE[0], never without its index → bash 3.2 expands it to nothing when the environment holds that name, so no
# file of the environment's choice is loaded and nothing is reported
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

# a local takes the export mark of an inherited name → the report would stand in every child's environment
unset -v event report

# shellcheck source-path=SCRIPTDIR source=lib/bounded-wait.sh
source "${BASH_SOURCE[0]%/*}/lib/bounded-wait.sh"
# shellcheck source-path=SCRIPTDIR source=lib/session-entrypoint.sh
source "${BASH_SOURCE[0]%/*}/lib/session-entrypoint.sh"
# shellcheck source-path=SCRIPTDIR source=lib/session-kind.sh
source "${BASH_SOURCE[0]%/*}/lib/session-kind.sh"
# shellcheck source-path=SCRIPTDIR source=lib/permission-answer.sh
source "${BASH_SOURCE[0]%/*}/lib/permission-answer.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/queue-session.sh
source "${BASH_SOURCE[0]%/*}/../scripts/lib/queue-session.sh"

readonly SCANNER="${BASH_SOURCE[0]%/*}/../scripts/lib/secret-scan.sh"
readonly OPENED_ROUTE=/api/queue/permission-prompts
readonly ENDED_ROUTE="${OPENED_ROUTE}/end"
# the install this hook stands in, never the environment's → queue-session.sh keeps this session's marks under it
readonly HOOK_DIR="${BASH_SOURCE[0]%/*}"
GA_ROOT="${HOOK_DIR%/*}"
# the settings read, the scan and the request together; an agent's prompt in the background opens only after this hook
readonly REPORT_DEADLINE_S=5

# The host's event, slurped → "opened" or "ended", the session id and the agent's id as a file name on one line, the
# route's body on the next; nothing for an event that names no session, or a prompt without its turn or tool.
# - an end: the agent's whole batch of calls resolved, or its turn ended → never one call's end, as another of the same
#   batch may still wait
# - the short field by tool: monitor/src/server/queue/prompt-target.ts → TARGET_FORM and getShownProgram hold the
#   rule; monitor/test/queue.permission-prompts.unit.test.ts compares the two
# - an address goes without its query and mark, and not at all with an account in it: a credential's usual places
# - a field over 16 KiB is left out: escaped, a longer one could pass the route's body limit and take the report with it
# shellcheck disable=SC2016  # jq's own variables and a backtick in its pattern
readonly EVENT_JQ='
def text(name): .[name] | strings | select(. != "");
def program:
  sub("\\A\\s+"; "") | sub("\\s+\\z"; "")
  | select(test("[\\n\\r;&|`]|[$<>]\\(") | not)
  | [splits("\\s")][0] // ""
  | select(test("\\A[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}\\z"));
def address: split("?")[0] | split("#")[0] // "" | select(test("\\Ahttps?://[^/\\\\@\\s]+(/|\\z)"; "i"));
def target:
  .tool_name as $tool
  | .tool_input | objects
  | if $tool == "Bash" then text("command") | program
    elif $tool == "WebFetch" then text("url") | address
    elif $tool == "AskUserQuestion" then .questions | arrays | .[0] | objects | text("question")
    elif $tool == "NotebookEdit" then text("notebook_path")
    elif $tool == "Read" or $tool == "Write" or $tool == "Edit" then text("file_path")
    else empty end
  | select(utf8bytelength <= 16384);
def agent: if has("agent_id") then {id: text("agent_id"), type: (text("agent_type") // "")} else null end;
def opened:
  {sessionId: text("session_id"), promptId: text("prompt_id"), agent: agent, tool: text("tool_name")}
  + ([target] | if length > 0 then {target: .[0]} else {} end);
select(length == 1) | .[0] | objects
| agent.id as $agent
| (if .hook_event_name == "PermissionRequest" then opened | ["opened", .]
   elif .hook_event_name | IN("PostToolBatch", "Stop", "SubagentStop") then
     {sessionId: text("session_id"), agentId: $agent} | ["ended", .]
   else empty end) as [$kind, $report]
| ([$kind, $report.sessionId, ($agent // "" | @uri)] | join("\u001f")), ($report | tojson)'

# The host's event on stdin → one report at the port the settings file states; nothing without that port, and nothing
# for a run nobody sits at, where no prompt waits for an answer at a terminal. An end goes out only for an agent whose
# prompt was reported: a mark in the session's awaiting set says so → the other batches of a session send nothing.
# shellcheck disable=SC2329  # invoked through run_with_deadline
report_event() {
  local event kind session agent mark
  event="$(/usr/bin/jq -sre "${EVENT_JQ}")" || return 0
  IFS=$'\x1f' read -r kind session agent <<<"${event%%$'\n'*}"
  # shellcheck disable=SC2310  # the status is the verdict
  mark="$(queue_get_awaiting_dir "${session}")/.prompt.${agent}" || return 0
  [[ "${kind}" == opened || -f "${mark}" ]] || return 0
  # shellcheck disable=SC2310  # the status is the verdict
  is_reported_session || return 0
  if [[ "${kind}" == opened ]]; then send_opened "${event#*$'\n'}" "${mark}"; else send_ended "${event#*$'\n'}" "${mark}"; fi
}

# → 0 for a session somebody sits at, with the monitor's port set for queue_send
# shellcheck disable=SC2329  # invoked through report_event
is_reported_session() {
  local session_kind
  set_permission_report_port
  session_kind="$(get_session_kind)"
  # shellcheck disable=SC2034  # read by queue_send
  QUEUE_PINNED_PORT="${ANSWER_SETTINGS_PORT}"
  [[ -n "${ANSWER_SETTINGS_PORT}" && -n "${session_kind}" ]]
}

# <report> <mark> → the report goes out, its short field only when the scan called it clean. The mark stands before it →
# the end follows a report whose reply was lost too; and again after it → an end that overtook the report took the first.
# shellcheck disable=SC2329  # invoked through report_event
send_opened() {
  local report="$1"
  put_mark "$2"
  # shellcheck disable=SC2310  # the status is the verdict
  if ! is_target_clean "${report}"; then
    report="$(printf '%s\n' "${report}" | /usr/bin/jq -c 'del(.target)')" || return 0
  fi
  # shellcheck disable=SC2310  # a report nobody took leaves its mark all the same
  printf '%s\n' "${report}" | queue_send POST "${OPENED_ROUTE}" - || true
  put_mark "$2"
}

# <mark> → the mark stands; one that cannot be written costs this wait's end alone
# shellcheck disable=SC2329  # invoked through send_opened
put_mark() {
  { mkdir -p -- "${1%/*}" && : >"$1"; } || true
}

# <report> <mark> → the end goes out, and the mark with it once the monitor took or refused it; no answer → the agent's
# next event tells it again
# shellcheck disable=SC2329  # invoked through report_event
send_ended() {
  local mark="$2" status=0
  # shellcheck disable=SC2310  # the status is the verdict
  printf '%s\n' "$1" | queue_post "${ENDED_ROUTE}" - || status=$?
  ((status != 1)) || return 0
  if ga_guard_path "${mark}"; then rm -f -- "${mark:?}"; fi
}

# <report> → 0 only when the secret scan ran over its short field and found nothing
# shellcheck disable=SC2329  # invoked through send_opened
is_target_clean() {
  printf '%s\n' "$1" | /usr/bin/jq -r '.target // empty' | /bin/bash -p "${SCANNER}"
}

# shellcheck disable=SC2310  # a report cut off or refused changes nothing at the prompt
run_with_deadline "${REPORT_DEADLINE_S}" report_event || true
