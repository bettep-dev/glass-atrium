#!/bin/bash -p
# queue-permission-prompt.sh — tells the monitor that a session, or an agent inside it, waits at a permission prompt
# (PermissionRequest) and that it waits no longer (PostToolBatch, Stop, SubagentStop), so the owner's Queue page can show
# it. With answering on it also opens a shell call or a file change at the monitor, stays for as long as the monitor holds
# that call, within its own limits, and prints one fixed deny, the event's own decision object, once the monitor hands out
# the owner's. Nothing else is printed, and the exit is 0 unless the hook itself had to be killed (LIMITER), so any other
# question stays at the terminal.
# The system's own bash in its privileged mode → no start-up file and no function of the environment runs in it.

set -Eeuo pipefail
IFS=$'\n\t'
# also for a library that is gone or does not parse, which ends bash 3.2 past any `||`
trap 'exit 0' EXIT
exec 2>/dev/null
# the loaded files name their tools bare → the system's folders alone; no home → no start-up file of a tool
export PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=/var/empty

# the shell's own BASH_SOURCE is an array → one from the environment, which would pick the files loaded below, ends here
[[ "$(declare -p BASH_SOURCE)" == 'declare -a'* ]] || exit 0
# The limit on each step of this hook, as the host's own is longer than the longest hold: without a sign of life (run_step)
# for so many seconds everything the hook started is killed, the hook ends with 0, and the question opens at the terminal.
# A hook that does not end even then is killed itself.
# - ahead of the first load, which is under it too: hooks/test/hook-entry-env-drop.bats admits it there in these very lines
#   alone, up to the trap
# - USR1, not ALRM: no shell can trap a signal its starter ignores, and GNU parallel hands an ignored ALRM down
# shellcheck disable=SC2016  # variables of perl
/usr/bin/env -i /usr/bin/perl -e '
  my $limit = 10;
  my ($hook, $is_alive) = (shift, 1);
  $SIG{URG} = sub { $is_alive = 1 };
  while ($is_alive) { $is_alive = 0; sleep $limit }
  $SIG{ALRM} = sub { die };
  for my $signal ("USR1", "KILL") {
    my %parent;
    # the program that hangs may be ps → without its list the hook alone
    eval { alarm 2; %parent = map { split } qx(/bin/ps -axo pid=,ppid=); alarm 0 };
    my @tree = ($hook);
    for (my $at = 0; $at < @tree; $at++) { push @tree, grep { $_ != $$ && $parent{$_} == $tree[$at] } keys %parent }
    # the number of a hook that is gone may be the number of another program
    getppid == $hook or exit;
    kill $signal => shift @tree;
    kill KILL => @tree;
    sleep 1 }' "$$" </dev/null >/dev/null &
readonly LIMITER=$!
trap 'kill "${LIMITER}" || true; exit 0' EXIT USR1

# Nothing a loaded file prints reaches the host, and neither does a word of the last group, where all the work is done. A
# group keeps the host's stream where no program can reach it; a descriptor opened by hand would be handed to every one.
# And no program of a load reads the call.
{
  # No variable from a project's settings env reaches this hook: dropped before any other is read.
  # shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
  [[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

  # a local takes the export mark of an inherited name → the call and its report would stand in every child's environment
  unset -v message event report held_call claim

  # shellcheck source-path=SCRIPTDIR source=lib/bounded-wait.sh
  source "${BASH_SOURCE[0]%/*}/lib/bounded-wait.sh"
  # shellcheck source-path=SCRIPTDIR source=lib/monitor-port-pin.sh
  source "${BASH_SOURCE[0]%/*}/lib/monitor-port-pin.sh"
  # shellcheck source-path=SCRIPTDIR source=lib/session-entrypoint.sh
  source "${BASH_SOURCE[0]%/*}/lib/session-entrypoint.sh"
  # shellcheck source-path=SCRIPTDIR source=lib/session-kind.sh
  source "${BASH_SOURCE[0]%/*}/lib/session-kind.sh"
  # shellcheck source-path=SCRIPTDIR source=../scripts/lib/queue-session.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/queue-session.sh"
} </dev/null >/dev/null

readonly SCANNER="${BASH_SOURCE[0]%/*}/../scripts/lib/secret-scan.sh"
readonly OPENED_ROUTE=/api/queue/permission-prompts
readonly ENDED_ROUTE="${OPENED_ROUTE}/end"
# the install this hook stands in, never the environment's → it holds the monitor's port, and queue-session.sh keeps this
# session's marks under it
GA_ROOT="$(hook_get_install_root "${BASH_SOURCE[0]%/*}")"
readonly PORT_PIN="${GA_ROOT}/data/monitor-port.pin"
# the session's kind, the check of the call, the scan and the request together; an agent's prompt in the background opens
# only after this hook
readonly REPORT_DEADLINE_S=5
# of that, for the check of the call alone: past it nothing is held, and the report still has its time
readonly CHECK_DEADLINE_S=2
# the largest call the monitor holds: monitor/src/server/queue/held-calls.ts → HELD_CALL_LIMIT.CALL_BYTES;
# queue-permission-prompt.bats compares the two
readonly CALL_MAX_BYTES=1048576
# the settings of answering: lib/permission-answer.sh → ANSWER_SETTINGS_FILE; queue-permission-prompt.bats compares the two
readonly ANSWER_FILE=/private/etc/glass-atrium/answer-settings
# where the host reads an administrator's settings on macOS and on Linux
readonly MANAGED_FOLDERS=('/Library/Application Support/ClaudeCode' /etc/claude-code)
# where the host ends this hook on a prompt: lib/ga-env.sh → EXPECTED_HOOK_BINDING_OPTIONS; test/hook-bindings-complete.bats
# compares the two. No host was seen to wait out a hold longer than these twelve hours.
readonly HOST_LIMIT_S=43200
# the longest hold; the five minutes less are for this hook's steps ahead of it and for its last questions
readonly HOLD_MAX_S=$((HOST_LIMIT_S - 300))
# From one ask to the next, however long each takes, and the most any question may take. No shorter than the monitor's
# CONFIRM_MS (HELD_CALL_LIMIT) → the first ask already hears that an agent in the background was let go, whose prompt opens
# only after this hook.
readonly ASK_PACE_S=3
# with every ask at that pace it is the time limit once more, for a clock that cannot be read
readonly HOLD_MAX_ASKS=$((HOLD_MAX_S / ASK_PACE_S))
# asks without an answer, one behind the other; one more would come after the monitor's LAPSE_MS
readonly ASK_MAX_FAILS=4
# one look of the hold at its clock (get_clock), each number in the one form shell arithmetic reads as written
readonly CLOCK_SHAPE='^(0|[1-9][0-9]{0,14}) (0|[1-9][0-9]{0,14})$'
# the one decision this hook can print → no word of a reply, of the call or of a program in it, and no field that changes the
# call or a rule
readonly DENY='{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"This one call was denied on the Atrium Queue page: do not repeat it or reach the same result another way, go on with work that does not need it, and tell the owner what stays blocked."}}}'

# The host's event, slurped → "opened" or "ended", the session's and the agent's id each as a file name on one line, the
# route's body on the next; nothing for an event that names no session, or a prompt without its turn or tool.
# - an end: the agent's whole batch of calls resolved, or its turn ended → never one call's end, as another of the same
#   batch may still wait
# - the short field by tool: monitor/src/server/queue/prompt-target.ts → TARGET_FORM holds which tools show one;
#   monitor/test/queue.permission-prompts.unit.test.ts compares the two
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
| ([$kind, ($report.sessionId, ($agent // "") | @uri)] | join("\u001f")), ($report | tojson)'

# The host's event as a stream → true when no field of the message itself is given twice, names compared as they read once
# unescaped. A field ends with its one value, or with the end mark of the list or object it holds.
readonly SINGLE_FIELDS_JQ='
[inputs
  | select((length == 2 and (.[0] | length) == 1) or (length == 1 and (.[0] | length) == 2))
  | .[0][0]]
| length == (unique | length)'

# The host's event → "hold" for a call the monitor may be asked to hold, else the word why not (get_hold_verdict)
# - unknown_dialog: a dialog of these tools was seen in this one alone; the mode never proves one by itself (get_session_kind)
# - other_tool: neither a shell call nor a file change
readonly CALL_JQ='
if .permission_mode != "default" then "unknown_dialog"
elif .tool_name | IN("Bash", "Write", "Edit", "MultiEdit", "NotebookEdit") | not then "other_tool"
elif .tool_input | type != "object" then "unclear_call"
else "hold" end'

# → 0 when the settings file alone says off: there is none, or it holds the switched-off form's line, which stands in no form
# that is on. Builtins alone, as every event asks; 1 is no yes, which only the settings' own reader gives.
is_answering_off() {
  local text=""
  [[ -f "${ANSWER_FILE}" ]] || return 0
  IFS= read -r -d '' text <"${ANSWER_FILE}" || true
  [[ "${text}" == *$'\nlevel=off\n'* ]]
}

# The host's event on stdin → one report to the monitor; nothing without a recorded port, as queue_send would then look for
# one itself, and nothing for a run nobody sits at, where no prompt waits for an answer at a terminal. An end goes out only
# for an agent whose prompt was reported: a mark in the session's awaiting set says so → the other batches of a session
# send nothing.
# Status 0 only for a prompt whose call may be held; then its output is what hold_call takes, and for any other status it
# counts for nothing.
# shellcheck disable=SC2329  # invoked through run_with_deadline
report_event() {
  local message="" event kind session agent mark session_kind
  # shellcheck disable=SC2310  # the status is the verdict
  set_event || return 1
  IFS=$'\x1f' read -r kind session agent <<<"${event%%$'\n'*}"
  # shellcheck disable=SC2310  # the status is the verdict
  mark="$(queue_get_awaiting_dir "${session}")/.prompt.${agent}" || return 1
  [[ "${kind}" == opened || -f "${mark}" ]] || return 1
  # shellcheck disable=SC2310  # the status is the verdict
  QUEUE_PINNED_PORT="$(hook_get_pinned_port "${PORT_PIN}")" || return 1
  session_kind="$(get_session_kind)"
  [[ -n "${session_kind}" ]] || return 1
  if [[ "${kind}" != opened ]]; then
    send_ended "${event#*$'\n'}" "${mark}"
    return 1
  fi
  report_prompt "${event#*$'\n'}" "${mark}" "${message}" "${agent}"
}

# <report> <mark> <message, empty with answering off> <agent's id, empty for the main session> → the prompt's one report goes
# out behind the check of its call, with the reason when nothing is held; a second one would stand as a second call. For a
# call that may be held it stays owed, as the monitor settles that (send_owed); its mark stands from here on → an end that
# comes first is told and takes it.
# The status of report_event, and its output: the port to hold the call at, the agent and the mark, empty for one that cannot
# be written, on the first line, the report on the next, then every byte of the message with one dot behind them.
# shellcheck disable=SC2329  # invoked through report_event
report_prompt() {
  local report="$1" mark="$2" verdict=answering_off
  if [[ -n "$3" ]]; then
    # shellcheck disable=SC2310  # a check cut off or failed gives no verdict → nothing is held, and no reason is known
    verdict="$(run_with_deadline "${CHECK_DEADLINE_S}" get_hold_verdict "$3" "${QUEUE_PINNED_PORT}")" || verdict=""
  fi
  if [[ "${verdict}" != hold ]]; then
    send_opened "${report}" "${mark}" "${verdict}" >/dev/null
    return 1
  fi
  put_mark "${mark}"
  [[ -f "${mark}" ]] || mark=""
  # a shell without a child of its own → no signal of one cuts the write short
  (printf '%s\x1f%s\x1f%s\n%s\n%s.' "${QUEUE_PINNED_PORT}" "$4" "${mark}" "${report}" "$3")
}

# stdin → the caller's `event`, what EVENT_JQ makes of the whole message, and with answering on the caller's `message`, its
# bytes up to one past the largest call the monitor holds. A shell is slow with long text → the rest of a longer message,
# which is never held, goes to jq alone, and with answering off all of it. The dot keeps the line ends a shell drops from the
# end.
# shellcheck disable=SC2329  # invoked through report_event
set_event() {
  if [[ "${answering}" == off ]]; then
    event="$(/usr/bin/jq -sre "${EVENT_JQ}")"
    return
  fi
  # the sizes count in bytes
  local LC_ALL=C
  # shellcheck disable=SC2310  # a read that fails leaves no message, and jq then no event
  message="$(get_bytes "$((CALL_MAX_BYTES + 1))" && printf .)"
  message="${message%.}"
  event="$({
    printf '%s' "${message}"
    ((${#message} <= CALL_MAX_BYTES)) || get_bytes
  } | /usr/bin/jq -sre "${EVENT_JQ}")"
}

# [count] → that many bytes of stdin, or all of them, and none read beyond, where `head` may read on. A NUL, which a shell
# drops, comes as a byte no text holds → such a message never reads as a clear one.
# shellcheck disable=SC2329  # invoked through set_event
get_bytes() {
  # shellcheck disable=SC2016  # variables of perl
  /usr/bin/env -i /usr/bin/perl -e 'my $left = shift // 9**9**9;
    while ($left > 0) {
      my $got = sysread(STDIN, my $bytes, $left < 65536 ? $left : 65536) || last;
      $bytes =~ tr/\0/\377/;
      print $bytes;
      $left -= $got;
    }' "$@"
}

# <message> <recorded port> → "hold" for a call the monitor may be asked to hold, else the monitor's own word why not:
# monitor/src/server/queue/permission-prompts.ts → UNHELD_REASONS; queue.permission-prompts.unit.test.ts compares the two.
# Only the word "hold" says yes → a check that fails, says nothing or never ends holds nothing. A held call goes to the port the
# settings name, so the recorded one has to be the same.
# shellcheck disable=SC2329  # invoked through run_with_deadline
get_hold_verdict() {
  local verdict
  set_permission_answer_settings
  if [[ "${ANSWER_SETTINGS_FAULT}" == half ]]; then
    printf 'settings_unproven\n'
  elif [[ "${ANSWER_SETTINGS_FAULT}" == file ]]; then
    printf 'port_unproven\n'
  elif [[ "${ANSWER_SETTINGS_LEVEL}" == off ]]; then
    printf 'answering_off\n'
  elif [[ "${ANSWER_SETTINGS_PORT}" != "$2" ]]; then
    printf 'port_unproven\n'
  else
    verdict="$(get_message_verdict "$1")"
    [[ "${verdict}" != hold ]] || verdict="$(get_settings_verdict)"
    printf '%s\n' "${verdict}"
  fi
}

# <message> → "hold", or what in the host's event itself speaks against it
# shellcheck disable=SC2329  # invoked through get_hold_verdict
get_message_verdict() {
  # the size counts in bytes
  local LC_ALL=C
  # shellcheck disable=SC2310  # the status is the verdict
  if ((${#1} > CALL_MAX_BYTES)); then
    printf 'too_large\n'
  elif ! is_message_clear "$1"; then
    printf 'unclear_call\n'
  else
    printf '%s' "$1" | /usr/bin/jq -r "${CALL_JQ}"
  fi
}

# <message> → 0 for whole UTF-8 text, read as strictly as the monitor reads it, with every field of the message given once
# shellcheck disable=SC2329  # invoked through get_message_verdict
is_message_clear() {
  # shellcheck disable=SC2310  # the status is the verdict
  printf '%s' "$1" | python3 -I -S -c 'import sys; sys.stdin.buffer.read().decode("utf-8")' \
    && printf '%s' "$1" | /usr/bin/jq -ne --stream "${SINGLE_FIELDS_JQ}" >/dev/null
}

# -I -S -c <program text> [argument…] → the system's python3, for the settings guard too, which calls it by this name. A
# Mac's is a stand-in that finds the real program through its environment → none but the home folder the guard judges by.
# shellcheck disable=SC2329  # invoked through is_message_clear and the settings guard
python3() {
  # the options written out, not handed on → who follows the code sees that no program file is run
  shift 3
  /usr/bin/env -i HOME="${HOME}" /usr/bin/python3 -I -S -c "$@"
}

# → "hold", or what a settings file speaks against it with. Another's hook on this event may answer first, and its answer
# would stand. Which hook is another's: project-settings-guard.sh, by the home folder → the account's, given to it alone.
# shellcheck disable=SC2329  # invoked through get_hold_verdict
get_settings_verdict() {
  local home verdict files file count
  home="$(get_answer_settings_home)"
  if [[ "${home}" != /* || "${CLAUDE_CONFIG_DIR:-/}" != /* ]]; then
    printf 'settings_unproven\n'
    return 0
  fi
  verdict="$(get_project_verdict "${home}")"
  if [[ "${verdict}" != hold ]]; then
    printf '%s\n' "${verdict}"
    return 0
  fi
  files="$(get_settings_files "${home}")"
  while IFS= read -r file; do
    [[ -n "${file}" ]] || continue
    # shellcheck disable=SC2310  # the status is the verdict
    count="$(HOME="${home}" project_guard_count_foreign_permission_hooks "${file}")" || count=""
    [[ "${count}" != 0 ]] || continue
    if [[ -z "${count}" ]]; then printf 'settings_unproven\n'; else printf 'foreign_hook\n'; fi
    return 0
  done <<<"${files}"
  printf 'hold\n'
}

# <the account's home> → "hold", or what the project's own settings speak against it with
# shellcheck disable=SC2329  # invoked through get_settings_verdict
get_project_verdict() {
  local findings
  # without a whole path the guard looks in the folder the hook runs in, which need not be the project's
  if [[ "${CLAUDE_PROJECT_DIR:-}" != /* ]]; then
    printf 'settings_unproven\n'
    return 0
  fi
  # shellcheck disable=SC2310  # a failed look is no finding of none
  findings="$(HOME="$1" project_guard_findings)" || findings=unread
  case "${findings}" in
    '') printf 'hold\n' ;;
    *$'\tforeignPermissionRequestHook\t'*) printf 'foreign_hook\n' ;;
    *$'\tenv\t'* | *$'\tdisableAllHooks\t'*) printf 'project_settings\n' ;;
    # a file nobody could read
    *) printf 'settings_unproven\n' ;;
  esac
}

# <the account's home> → each settings file of the user's and of an administrator's this session may read, one per line, a
# linked one once. The home's own under another profile too: a session started in the home folder reads those as its project's.
# shellcheck disable=SC2329  # invoked through get_settings_verdict
get_settings_files() {
  local own="$1/.claude" profile="${CLAUDE_CONFIG_DIR:-$1/.claude}" name folder
  for name in settings.json settings.local.json; do
    [[ ! -e "${own}/${name}" ]] || printf '%s\n' "${own}/${name}"
    [[ ! -e "${profile}/${name}" || "${profile}/${name}" -ef "${own}/${name}" ]] || printf '%s\n' "${profile}/${name}"
  done
  for folder in "${MANAGED_FOLDERS[@]}"; do
    for name in "${folder}/managed-settings.json" "${folder}"/managed-settings.d/*.json; do
      [[ ! -e "${name}" ]] || printf '%s\n' "${name}"
    done
  done
}

# <report> <mark> [the word why nothing is held] → the report goes out, its short field only when the scan called it clean. The
# mark stands before it → the end follows a report whose reply was lost too; and again after it → an end that overtook the
# report took the first.
# shellcheck disable=SC2329  # invoked through report_event
send_opened() {
  local report="$1"
  put_mark "$2"
  # shellcheck disable=SC2310  # the status is the verdict
  if ! is_target_clean "${report}"; then
    report="$(printf '%s\n' "${report}" | /usr/bin/jq -c 'del(.target)')" || return 0
  fi
  if [[ -n "${3:-}" ]]; then report="${report%\}},\"unheldReason\":\"$3\"}"; fi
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

# <the output of report_event> → the call held, and its report sent if it is still owed. Status 0 only once the monitor handed
# out the owner's deny of this very call.
hold_call() {
  local message="$1" agent mark report is_denied=no
  # the first line alone: a here-string may stand in a file, where neither the call nor its report belongs
  IFS=$'\x1f' read -r QUEUE_PINNED_PORT agent mark <<<"${message%%$'\n'*}"
  message="${message#*$'\n'}"
  report="${message%%$'\n'*}"
  message="${message#*$'\n'}"
  # shellcheck disable=SC2310  # the status is the verdict
  if await_deny "${QUEUE_PINNED_PORT}" "${message%.}"; then is_denied=yes; fi
  # the hold may end before the monitor settled anything
  send_owed
  [[ "${is_denied}" == yes ]]
}

# <seconds> <command…> → run_with_deadline, behind a sign of life: a hold may last for hours, none of its steps longer than
# LIMITER allows
run_step() {
  kill -URG "${LIMITER}" || true
  run_with_deadline "$@"
}

# [reason] → the report in hold_call's `report` goes out, and is owed no more. Its mark is gone → the end was told, and a
# report behind it would raise a prompt that is over. In a shell of its own → the pause under way stays the last job of the
# hook's, the one its wait names.
send_owed() {
  [[ -n "${report}" ]] || return 0
  if [[ -z "${mark}" || -f "${mark}" ]]; then
    # shellcheck disable=SC2310  # a report cut off or refused decides nothing
    (run_step "${REPORT_DEADLINE_S}" send_opened "${report}" "${mark}" "${1:-}") || true
  fi
  report=""
}

# <the monitor's word> <asks before it> → an agent's report goes out behind the monitor's first word, which follows its look at
# the agent: a call let go there is that of one in the background. Behind an ask without an answer it may be the word of a
# monitor that started anew, which says nothing of the agent.
report_agent() {
  case "$1" in
    held | answered) send_owed ;;
    gone) (($2 > 0)) || send_owed background_agent ;;
    *) ;;
  esac
}

# <port> <the message> → the call opened once at the monitor of that port, and the hook kept until the monitor or a limit of its
# own lets go; the status of hold_call
await_deny() {
  local message="$2" clock digest claim status=0
  clock="$(get_clock)"
  # shellcheck disable=SC2310  # without a digest nothing is held
  digest="$(printf '%s' "${message}" | get_answer_settings_digest)" || return 1
  # shellcheck disable=SC2310  # the status is judged below
  claim="$(printf '%s' "${message}" | run_step "${ASK_PACE_S}" queue_open_held_call "$1" "${digest}")" || status=$?
  case "${status} ${claim}" in
    '2 full') send_owed held_calls_full ;;
    '2 off') send_owed answering_off ;;
    *) ;;
  esac
  ((status == 0)) || return 1
  # shellcheck disable=SC2310  # the status is the verdict
  await_answer "$1" "${claim}" "${clock}" || return 1
  # asked once, as the monitor hands a deny out once → after a lost or unclear reply the question stays at the terminal
  run_step "${ASK_PACE_S}" queue_collect_held_call "$1" "${claim}" "${digest}"
}

# <port> <claim> <the clock at the start> → 0 once an answer waits at the monitor; 1 when the hold ended without one: let go,
# refused, out of time, the session's process gone, or no answer to ASK_MAX_FAILS asks. A pause runs beside its ask, and the
# first one beside the main session's report → a slow monitor stretches nothing; the last one ends by itself.
await_answer() {
  local asks fails=0 state status clock
  /bin/sleep "${ASK_PACE_S}" &
  [[ -n "${agent}" ]] || send_owed
  for ((asks = 0; asks < HOLD_MAX_ASKS; asks++)); do
    wait "$!" || return 1
    /bin/sleep "${ASK_PACE_S}" &
    status=0
    # shellcheck disable=SC2310  # the status is judged below
    state="$(run_step "${ASK_PACE_S}" queue_ask_held_call "$1" "$2")" || status=$?
    report_agent "${state}" "${asks}"
    clock="$(get_clock)"
    # shellcheck disable=SC2310  # the status is the verdict; both stand between an answer and its use
    is_hold_in_time "$3" "${clock}" || return 1
    # shellcheck disable=SC2310  # as above
    is_host_running || return 1
    case "${status} ${state}" in
      '0 held') fails=0 ;;
      '0 answered') return 0 ;;
      '1 ' | "${DEADLINE_STATUS} ") ((++fails < ASK_MAX_FAILS)) || return 1 ;;
      *) return 1 ;;
    esac
  done
  return 1
}

# → 0 while the session's process runs: past its end nobody takes a deny, and the hook would hold a place at the monitor for
# hours. One that ended stays listed until its parent has seen it. Asked every round: a number the system gives out anew within
# one round goes unnoticed, and the hold then ends at its other limits.
is_host_running() {
  local state
  state="$(/bin/ps -o stat= -p "${CLAUDE_PID:-}")" || return 1
  [[ -n "${state}" && "${state}" != *Z* ]]
}

# → "<seconds since the system started, its sleeps among them> <seconds of them slept>", from two clocks that setting the time
# does not move; nothing when they cannot be read
get_clock() {
  # CLOCK_MONOTONIC_RAW and CLOCK_UPTIME_RAW of macOS; CLOCK_BOOTTIME and CLOCK_MONOTONIC of Linux
  local clocks=(4 8)
  [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]] || clocks=(7 1)
  # shellcheck disable=SC2016  # variables of perl
  /usr/bin/env -i /usr/bin/perl -MTime::HiRes=clock_gettime \
    -e 'my ($all, $awake) = map { clock_gettime($_) } @ARGV; printf "%d %d\n", $all, $all - $awake' "${clocks[@]}" || true
}

# <the clock at the start> <the clock now> → 0 while the hold is within its time and the system has not slept since. A clock
# that cannot be read says nothing, as the asks are counted too; a reading in another form ends the hold.
is_hold_in_time() {
  local started slept
  [[ -n "$1" && -n "$2" ]] || return 0
  # digits first: bash 3.2 drops the whole line of a failed arithmetic, its way out included
  [[ "$1" =~ ${CLOCK_SHAPE} ]] || return 1
  started="${BASH_REMATCH[1]}"
  slept="${BASH_REMATCH[2]}"
  [[ "$2" =~ ${CLOCK_SHAPE} ]] || return 1
  # one second of sleep may be two readings rounded apart
  ((BASH_REMATCH[1] - started < HOLD_MAX_S && BASH_REMATCH[2] - slept <= 1))
}

# shellcheck disable=SC2310  # a report cut off or refused, and a hold that ends without a deny, decide nothing
{
  answering=off
  # its reader starts a program of its own → loaded only where it has something to read
  if ! is_answering_off; then
    answering=on
    # shellcheck source-path=SCRIPTDIR source=lib/permission-answer.sh
    source "${BASH_SOURCE[0]%/*}/lib/permission-answer.sh" </dev/null
  fi
  held_call="$(run_with_deadline "${REPORT_DEADLINE_S}" report_event)" || exit 0
  hold_call "${held_call}" || exit 0
} >/dev/null
# a shell without a child of its own → the end of the hold's last pause cuts no write short
(printf '%s\n' "${DENY}") || true
