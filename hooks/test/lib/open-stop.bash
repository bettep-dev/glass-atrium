#!/usr/bin/env bash
# open-stop.bash — one sandboxed session tree and its agents, shared by the suites of the open-stop mark
# (hooks/lib/open-stop.sh). Every state is built by its producer: track-outcome.sh writes or removes the
# mark at a SubagentStop, agent-tracker.sh writes and removes the live-child marker, and
# advisory-subagent-budget.sh lists on a main-session tool call. Callers source it at file scope and call
# open_stop_sandbox in setup. Hermetic: HOME and GA_DATA_ROOT point into BATS_TEST_TMPDIR, the registry
# path names no file, and every database write targets a socket that cannot exist.
# shellcheck disable=SC2034,SC2154  # the suites read the names set here · bats assigns BATS_TEST_DIRNAME, BATS_TEST_TMPDIR and output

OPEN_STOP_HOOKS="${BATS_TEST_DIRNAME}/.."
OPEN_STOP_TAG="[subagent-open-stop-advisory]"
TEAMMATE_KIND="in_process_teammate"
NO_BLOCK_MESSAGE="The run is going; I will report when it ends."

# <name> → a fresh tree, one per name
open_stop_sandbox() {
  SANDBOX="${BATS_TEST_TMPDIR}/open-stop-$1"
  OS_HOME="${SANDBOX}/home"
  OS_DATA="${OS_HOME}/.glass-atrium"
  OS_PROJECT="${OS_HOME}/.claude/projects/proj"
  OS_MARKS="${OS_DATA}/data/open-stops"
  OS_LIVE="${OS_DATA}/data/live-children"
  OS_CONFIG_DIR=""
  mkdir -p "${OS_PROJECT}/S1/subagents" "${OS_PROJECT}/S2/subagents" "${SANDBOX}/counters"
}

# <agent id> <task kind, or none for no sidecar> <session> <token>... → the agent's sidecar and its own
# transcript, oldest entry first: work (a tool call and its result) · text (a closing message with no
# block) · block (a message holding a complete [COMPLETION] block) · mention (prose that names the block
# without holding one) · pad (about 4 KB of plain text) · structured (a consumed StructuredOutput call) ·
# torn (a last line cut mid-write) · odd (JSON entries of no known shape) · and, for the background command
# <id>: command:<id> (started with the call flag) · moved:<id> (a foreground call the host moved to the
# background) · notice:<id>, failed:<id> (its end notice) · progress:<id> (a notice that reports no end) ·
# blob:<id> (the host's second copy of the end notice) · quoted:<id> (the notice text inside a tool result) ·
# stopped:<id> (the agent's own TaskStop); non-zero on an unknown token
write_agent() {
  local aid="$1" kind="$2" dir="${OS_PROJECT}/$3/subagents" token pad
  shift 3
  printf -v pad '%4000s' ''
  [[ "${kind}" == none ]] \
    || jq -nc --arg a "${aid}" --arg k "${kind}" '{agentType: $a, customAgentType: null, taskKind: $k}' \
      >"${dir}/agent-${aid}.meta.json"
  : >"${dir}/agent-${aid}.jsonl"
  for token in "$@"; do
    case "${token}" in
      work) jq -nc '{type: "assistant", message: {role: "assistant",
          content: [{type: "tool_use", id: "toolu_1", name: "Bash", input: {command: "make test"}}]}},
        {type: "user", message: {role: "user",
          content: [{type: "tool_result", tool_use_id: "toolu_1", content: "ok"}]}}' ;;
      text) write_agent_text "${NO_BLOCK_MESSAGE}" ;;
      block) write_agent_text $'Finished.\n\n[COMPLETION]\nresult: done\ntask_type: cleanup\nmetric_pass: true\nconfidence: high\nsummary: tidied the imports\n[/COMPLETION]' ;;
      mention) write_agent_text "I will send the [COMPLETION] block once the run ends." ;;
      pad) write_agent_text "${pad// /x}" ;;
      structured) write_agent_call toolu_so StructuredOutput '{"summary": "ok"}' '{}' ;;
      torn) printf '{"type": "assis' ;;
      odd) printf '%s\n' '[1]' '"x"' '{"type": "user", "toolUseResult": 3}' '{"type": "attachment"}' \
        '{"type": "user", "toolUseResult": {"backgroundTaskId": 7, "task_id": [], "task_type": 1}}' \
        '{"type": "attachment", "attachment": {"commandMode": "task-notification", "prompt": 5}}' ;;
      command:*) write_agent_command "${token#*:}" '{"command": "make long", "run_in_background": true}' ;;
      moved:*) write_agent_command "${token#*:}" '{"command": "make long"}' ;;
      notice:*) write_agent_notice "${token#*:}" '<status>completed</status>' ;;
      failed:*) write_agent_notice "${token#*:}" '<status>failed</status>' ;;
      progress:*) write_agent_notice "${token#*:}" '<event>one line</event>' ;;
      blob:*) write_agent_notice "${token#*:}" '<status>completed</status>' | jq -c '.type = "api-request-blob"' ;;
      quoted:*) write_agent_call toolu_q Bash '{"command": "cat notes"}' \
        "$(write_agent_notice "${token#*:}" '<status>completed</status>' | jq -c '{stdout: .attachment.prompt}')" ;;
      stopped:*) write_agent_call toolu_s TaskStop "$(jq -nc --arg i "${token#*:}" '{task_id: $i}')" \
        "$(jq -nc --arg i "${token#*:}" '{message: "stopped", task_id: $i, task_type: "local_bash", command: "make long"}')" ;;
      *) return 1 ;;
    esac >>"${dir}/agent-${aid}.jsonl"
  done
}

write_agent_text() {
  jq -nc --arg t "$1" '{type: "assistant", message: {role: "assistant", content: [{type: "text", text: $t}]}}'
}

# <tool use id> <tool name> <input JSON> <toolUseResult JSON> → a call and its result
write_agent_call() {
  jq -nc --arg i "$1" --arg n "$2" --argjson in "$3" --argjson r "$4" \
    '{type: "assistant", message: {role: "assistant", content: [{type: "tool_use", id: $i, name: $n, input: $in}]}},
     {type: "user", message: {role: "user", content: [{type: "tool_result", tool_use_id: $i, content: ($r.stdout // "ok")}]},
      toolUseResult: $r}'
}

# <command id> <input JSON> → a Bash call that went to the background as that command
write_agent_command() {
  write_agent_call "toolu_$1" Bash "$2" \
    "$(jq -nc --arg i "$1" '{stdout: "", backgroundTaskId: $i, backgroundOutputPath: "/tmp/\($i).output"}')"
}

# <command id> <status or event tag> → the host's notice about a background command
write_agent_notice() {
  jq -nc --arg i "$1" --arg s "$2" '{type: "attachment", attachment: {type: "queued_command",
    commandMode: "task-notification", origin: {kind: "task-notification", producer: "system"},
    prompt: "<task-notification>\n<task-id>\($i)</task-id>\n<tool-use-id>toolu_\($i)</tool-use-id>\n\($s)\n<summary>done</summary>\n</task-notification>"}}'
}

# <agent id> <name> <session> [last_assistant_message] [stop_hook_active] [inline messages JSON] → the envelope of
# the agent's SubagentStop: the teammate's name as its type and the PARENT transcript, as the host's does
get_stop_envelope() {
  jq -nc --arg a "$1" --arg n "$2" --arg s "$3" --arg t "${OS_PROJECT}/$3.jsonl" --arg m "${4:-}" --argjson c "${5:-false}" --argjson i "${6:-null}" \
    '{hook_event_name: "SubagentStop", agent_id: $a, agent_type: $n, session_id: $s, transcript_path: $t, stop_hook_active: $c}
     + (if $m == "" then {} else {last_assistant_message: $m} end)
     + (if $i == null then {} else {messages: $i} end)'
}

# the arguments of get_stop_envelope → that stop through the recorder, in the profile OS_CONFIG_DIR names (empty
# = the home's own); its stdout is kept for get_send_back
stop_agent() {
  get_stop_envelope "$@" \
    | env HOME="${OS_HOME}" CLAUDE_CONFIG_DIR="${OS_CONFIG_DIR}" GA_DATA_ROOT="${OS_DATA}" PGHOST="/nonexistent-socket-xyzzy" \
      CLAUDE_GATE_INFLIGHT="" T9_CORRECTION_DETECTION="false" CLAUDE_AGENT_REGISTRY_FILE="${SANDBOX}/no-registry.json" \
      SUBAGENT_TOOL_BUDGET_DIR="${SANDBOX}/counters" OUTCOME_SPOOL_DIR="${SANDBOX}/spool" \
      bash "${OPEN_STOP_HOOKS}/track-outcome.sh" >"${SANDBOX}/stop.out" 2>/dev/null
}

# <agent id> <name> <session> [last_assistant_message] → the agent's turn to its real end: that stop and, when
# it was sent back, the stop of its continuation
end_turn() {
  stop_agent "$1" "$2" "$3" "${4:-}"
  [[ -z "$(get_send_back)" ]] || stop_agent "$1" "$2" "$3" "${4:-}" true
}

# → the reason the last stop sent its agent back with; nothing when it let the stop stand
get_send_back() {
  [[ ! -s "${SANDBOX}/stop.out" ]] || jq -r 'select(.decision == "block") | .reason' "${SANDBOX}/stop.out"
}

# → how many outcome rows the recorder kept: every one is spooled, the database being unreachable
get_row_count() {
  find "${SANDBOX}/spool" -type f 2>/dev/null | wc -l | tr -d ' '
}

# <hook_event_name> <agent id> [stop_hook_active] → agent-tracker.sh writes or removes the agent's live-child marker
track_agent() {
  jq -nc --arg e "$1" --arg a "$2" --argjson c "${3:-false}" \
    '{hook_event_name: $e, agent_id: $a, agent_type: "mate-one", stop_hook_active: $c}' \
    | GA_DATA_ROOT="${OS_DATA}" PGHOST="/nonexistent-socket-xyzzy" bash "${OPEN_STOP_HOOKS}/agent-tracker.sh" >/dev/null 2>&1
}

# [session] → the main session's next tool call; sets status, output (stdout) and stderr
main_call() {
  local session="${1:-S1}"
  run --separate-stderr env GA_DATA_ROOT="${OS_DATA}" SUBAGENT_TOOL_BUDGET_DIR="${SANDBOX}/counters" \
    SUBAGENT_TOOL_BUDGET_OFF="" bash -c 'printf "%s" "$1" | bash "$2"' _ \
    "$(jq -nc --arg s "${session}" --arg t "${OS_PROJECT}/${session}.jsonl" \
      '{session_id: $s, transcript_path: $t, tool_name: "Read", tool_input: {file_path: "/tmp/notes.md"}}')" \
    "${OPEN_STOP_HOOKS}/advisory-subagent-budget.sh"
}

# → the additionalContext of the hook's one stdout object, the field the model reads; nothing when stdout is empty
get_context() {
  [[ -z "${output}" ]] || jq -r '.hookSpecificOutput | select(.hookEventName == "PreToolUse") | .additionalContext' <<<"${output}"
}

# <path> <minutes ago, negative for ahead of now> → the file's modification time, standing in for elapsed time
age() {
  python3 -c 'import os, sys, time; t = time.time() - int(sys.argv[2]) * 60; os.utime(sys.argv[1], (t, t))' "$1" "$2"
}
