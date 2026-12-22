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

# <name> → a fresh tree, one per name
open_stop_sandbox() {
  SANDBOX="${BATS_TEST_TMPDIR}/open-stop-$1"
  OS_HOME="${SANDBOX}/home"
  OS_DATA="${OS_HOME}/.glass-atrium"
  OS_PROJECT="${OS_HOME}/.claude/projects/proj"
  OS_MARKS="${OS_DATA}/data/open-stops"
  OS_LIVE="${OS_DATA}/data/live-children"
  mkdir -p "${OS_PROJECT}/S1/subagents" "${OS_PROJECT}/S2/subagents" "${SANDBOX}/counters"
}

# <agent id> <task kind, or none for no sidecar> <session> <token>... → the agent's sidecar and its own
# transcript, oldest entry first: work (a tool call and its result) · text (a closing message with no
# block) · block (a message holding a complete [COMPLETION] block) · mention (prose that names the block
# without holding one) · pad (about 4 KB of plain text); non-zero on an unknown token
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
      text) write_agent_text "The run is going; I will report when it ends." ;;
      block) write_agent_text $'Finished.\n\n[COMPLETION]\nresult: done\ntask_type: cleanup\nmetric_pass: true\nconfidence: high\nsummary: tidied the imports\n[/COMPLETION]' ;;
      mention) write_agent_text "I will send the [COMPLETION] block once the run ends." ;;
      pad) write_agent_text "${pad// /x}" ;;
      *) return 1 ;;
    esac >>"${dir}/agent-${aid}.jsonl"
  done
}

write_agent_text() {
  jq -nc --arg t "$1" '{type: "assistant", message: {role: "assistant", content: [{type: "text", text: $t}]}}'
}

# <agent id> <name> <session> [last_assistant_message] → the agent's SubagentStop through the recorder;
# the envelope carries the teammate's name as its type and the PARENT transcript, as the host's does
stop_agent() {
  jq -nc --arg a "$1" --arg n "$2" --arg s "$3" --arg t "${OS_PROJECT}/$3.jsonl" --arg m "${4:-}" \
    '{hook_event_name: "SubagentStop", agent_id: $a, agent_type: $n, session_id: $s, transcript_path: $t}
     + (if $m == "" then {} else {last_assistant_message: $m} end)' \
    | env HOME="${OS_HOME}" GA_DATA_ROOT="${OS_DATA}" PGHOST="/nonexistent-socket-xyzzy" \
      CLAUDE_GATE_INFLIGHT="" T9_CORRECTION_DETECTION="false" CLAUDE_AGENT_REGISTRY_FILE="${SANDBOX}/no-registry.json" \
      SUBAGENT_TOOL_BUDGET_DIR="${SANDBOX}/counters" OUTCOME_SPOOL_DIR="${SANDBOX}/spool" \
      bash "${OPEN_STOP_HOOKS}/track-outcome.sh" >/dev/null 2>&1
}

# <hook_event_name> <agent id> → agent-tracker.sh writes or removes the agent's live-child marker
track_agent() {
  jq -nc --arg e "$1" --arg a "$2" '{hook_event_name: $e, agent_id: $a, agent_type: "mate-one"}' \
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
