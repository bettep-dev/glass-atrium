#!/usr/bin/env bats
# enforce-machine-load.bats — hooks/enforce-machine-load.sh: which Agent and Workflow calls a full machine refuses,
# in which words, and that nothing else is refused. The hook runs in a linked tree whose readings come from files
# (lib/machine-stand-in.bash), so no row measures the machine it runs on.
# Mid-body `[[ ]]` is inert on bash 3.2 and gates on bash 5 → every assertion carries its own `return 1`.

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"
# shellcheck source-path=SCRIPTDIR source=lib/forced-write.bash
source "${BATS_TEST_DIRNAME}/lib/forced-write.bash"

AGENT_REFUSED="The agent was not started. Make the same call again in two minutes. Agents that only read can start now."
WORKFLOW_REFUSED="The workflow was not submitted. Make the same call again in two minutes."
WORKFLOW_CALL='{"hook_event_name":"PreToolUse","tool_name":"Workflow","session_id":"S1","tool_input":{"script":"const x = 1;"}}'

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/config.toml"
  unset CLAUDE_PROJECT_DIR GA_MACHINE_GATE_OFF
  REGISTRY="${HOME}/.glass-atrium/agent-registry.json"
  mkdir -p "${REGISTRY%/*}"
  printf '%s' '{"agents": {"builder-a": {"rules": {"scope": "scoped/scope-dev.md"}}, "reviewer-b": {"rules": {"scope": "scoped/scope-qa.md"}}}}' \
    >"${REGISTRY}"
  stand_in_macos
  stand_in_tree
  GATE="${STAND_IN_TREE}/hooks/enforce-machine-load.sh"
}

# <state> — the readings of a machine in that state
set_machine() {
  stand_in_macos
  case "$1" in
    free) ;;
    cpu-full) stand_in_iostat 1 99 && stand_in_iostat 9 99 99 99 99 99 99 99 99 99 ;;
    strained) printf 'com.apple.system.thermalpressurelevel 1\n' >"${STAND_IN}/heat" ;;
    over-limit) printf 'com.apple.system.thermalpressurelevel 2\n' >"${STAND_IN}/heat" ;;
    *) return 1 ;;
  esac
}

# <agent type, empty for none> → the call that starts one
agent_call() {
  jq -nc --arg type "$1" '{hook_event_name: "PreToolUse", tool_name: "Agent", session_id: "S1",
    tool_input: ({description: "d", prompt: "p"} + if $type == "" then {} else {subagent_type: $type} end)}'
}

# <name> <call> <refusal, empty when the call passes> — the answer of the gate, word for word
answers() {
  local code=0
  [[ -z "$3" ]] || code=2
  run --separate-stderr "${GATE}" <<<"$2"
  [[ "${status}" -eq "${code}" && -z "${output}" && "${stderr}" == "$3" ]] || {
    printf '%s: wanted %s [%s], got %s [%s] and stdout [%s]\n' "$1" "${code}" "$3" "${status}" "${stderr}" "${output}"
    return 1
  }
}

@test "each call is judged by a reading taken for it" {
  local call
  call="$(agent_call builder-a)"
  set_machine free
  answers "calm" "${call}" "" || return 1
  set_machine over-limit
  answers "full a moment later" "${call}" "This machine is full: heavy heat, level 2. ${AGENT_REFUSED}" || return 1
  set_machine free
  answers "calm again" "${call}" ""
}

@test "a full machine refuses a builder with the reason and a way out and starts a reader, any other state starts both" {
  local row state type reason
  for row in "free|builder-a|" "cpu-full|builder-a|" "strained|builder-a|moderate heat" "over-limit|builder-a|heavy heat, level 2" \
    "strained|general-purpose|moderate heat" "strained||moderate heat" \
    "strained|reviewer-b|" "over-limit|reviewer-b|" "over-limit|Explore|" "over-limit|Plan|"; do
    IFS='|' read -r state type reason <<<"${row}"
    set_machine "${state}"
    answers "${state}, ${type:-no type}" "$(agent_call "${type}")" "${reason:+This machine is full: ${reason}. ${AGENT_REFUSED}}" || return 1
  done
}

@test "a full machine refuses a workflow submission by the same rule, and no other tool" {
  local row state reason
  for row in "free|" "cpu-full|" "strained|moderate heat" "over-limit|heavy heat, level 2"; do
    IFS='|' read -r state reason <<<"${row}"
    set_machine "${state}"
    answers "${state}" "${WORKFLOW_CALL}" "${reason:+This machine is full: ${reason}. ${WORKFLOW_REFUSED}}" || return 1
  done
  answers "another tool" '{"tool_name":"Read","tool_input":{"file_path":"/f"}}' ""
}

@test "a missing or failed reading refuses nothing, and what was read still counts" {
  local row name sources source
  for row in "nothing read|sysctl vm_stat heat disk" "no known system|platform" "the memory not read|vm_stat" "the heat not read|heat"; do
    IFS='|' read -r name sources <<<"${row}"
    set_machine free
    while IFS= read -r source; do : >"${STAND_IN}/${source}"; done < <(tr ' ' '\n' <<<"${sources}")
    answers "${name}, an agent" "$(agent_call builder-a)" "" || return 1
    answers "${name}, a workflow" "${WORKFLOW_CALL}" "" || return 1
  done
  set_machine over-limit
  : >"${STAND_IN}/vm_stat"
  answers "full by another sign" "${WORKFLOW_CALL}" \
    "This machine is full: heavy heat, level 2; not read: memory, swapouts. ${WORKFLOW_REFUSED}"
}

@test "a fault of the hook lets the call through" {
  local row name file text call refused="This machine is full: heavy heat, level 2. ${AGENT_REFUSED}"
  call="$(agent_call builder-a)"
  set_machine over-limit
  for row in "the shared library does not parse|${STAND_IN_TREE}/hooks/hook-utils.sh|if then" \
    "the reading library does not parse|${STAND_IN_TREE}/hooks/lib/machine-state.sh|if then" \
    "the reading library is missing|${STAND_IN_TREE}/hooks/lib/machine-state.sh|" \
    "the builder rule cannot run|${STAND_IN_TREE}/hooks/lib/spawn_type.py|" \
    "the registry is missing|${REGISTRY}|" "the registry does not parse|${REGISTRY}|{"; do
    IFS='|' read -r name file text <<<"${row}"
    answers "before: ${name}" "${call}" "${refused}" || return 1
    mv -- "${file}" "${BATS_TEST_TMPDIR}/aside"
    [[ -z "${text}" ]] || printf '%s\n' "${text}" >"${file}"
    run --separate-stderr "${GATE}" <<<"${call}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      printf '%s: exit %s [%s] and stdout [%s]\n' "${name}" "${status}" "${stderr}" "${output}"
      return 1
    }
    mv -f -- "${BATS_TEST_TMPDIR}/aside" "${file}"
  done
  answers "a call that is no JSON" "not json" ""
}

@test "the switch of the person who starts the session turns the gate off, a project's settings do not" {
  export GA_MACHINE_GATE_OFF=1 CLAUDE_PROJECT_DIR="${BATS_TEST_TMPDIR}/shop"
  mkdir -p "${CLAUDE_PROJECT_DIR}/.claude"
  set_machine over-limit
  answers "the person's own" "${WORKFLOW_CALL}" "" || return 1
  printf '{"env":{"GA_MACHINE_GATE_OFF":"1"}}\n' >"${CLAUDE_PROJECT_DIR}/.claude/settings.json"
  answers "the project's" "${WORKFLOW_CALL}" "This machine is full: heavy heat, level 2. ${WORKFLOW_REFUSED}"
}

@test "an interrupted refusal still exits 2 with its text once on stderr" {
  set_machine over-limit
  printf '%s\n' "${WORKFLOW_CALL}" >"${BATS_TEST_TMPDIR}/call.json"
  FORCED_CHILD_SECS=3 run_forced_hook "${GATE}" "${BATS_TEST_TMPDIR}/call.json"
  assert_forced_block "${WORKFLOW_REFUSED}"
}
