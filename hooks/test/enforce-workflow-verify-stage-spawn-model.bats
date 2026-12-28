#!/usr/bin/env bats
# enforce-workflow-verify-stage.sh — the spawn-model advisory.
#
# A judging or planning agent type (registry phase review or planning) spawned with a `model` option
# other than its frontmatter pin draws one advisory: on stderr, and in hook mode also in the one
# stdout hookSpecificOutput.additionalContext object, beside every other note the same call printed
# (enforce-workflow-verify-stage-model-context.bats pins that channel). --lint keeps stdout empty and
# exits 0, as for every advisory.
#
# Hermetic: the registry and the agents dir are fixtures under BATS_TEST_TMPDIR, read through the
# hook's override variables, so no run reads the live install. Model values are placeholders; the
# hook treats them as opaque text.

bats_require_minimum_version 1.5.0

HOOK_SH="${BATS_TEST_DIRNAME}/../enforce-workflow-verify-stage.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export WORKFLOW_GATE_AGENTS_DIR="${BATS_TEST_TMPDIR}/agents"
  export WORKFLOW_GATE_REGISTRY_FILE="${BATS_TEST_TMPDIR}/agent-registry.json"
  mkdir -p "${WORKFLOW_GATE_AGENTS_DIR}"
  cat >"${WORKFLOW_GATE_REGISTRY_FILE}" <<'EOF'
{"agents": {
  "glass-atrium-qa-code-reviewer": {"phase": "review"},
  "glass-atrium-qa-debugger": {"phase": "review"},
  "glass-atrium-intel-planner": {"phase": "planning"},
  "glass-atrium-intel-researcher": {"phase": "research"}
}}
EOF
  seed_pin glass-atrium-qa-code-reviewer tier-heavy
}

# Args: $1=agent type $2=frontmatter model pin.
seed_pin() {
  printf -- '---\nname: %s\nmodel: %s\neffort: high\n---\nBody.\n' "${1}" "${2}" >"${WORKFLOW_GATE_AGENTS_DIR}/${1}.md"
}

# Hook mode on a Workflow envelope; stdout and stderr kept apart.
run_hook() {
  run --separate-stderr bash -c '
    payload="$(jq -n --arg s "$1" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | WORKFLOW_GATE_FIRED_LOG="$3" bash "$2"
  ' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

run_lint() {
  run --separate-stderr bash -c 'printf "%s" "$1" | WORKFLOW_GATE_FIRED_LOG="$3" bash "$2" --lint' _ "${1}" "${HOOK_SH}" "${TRACE_LOG}"
}

# The advisory's line on stderr, empty without one.
get_note() {
  printf '%s\n' "${stderr}" | grep -F 'ADVISORY (spawn model' || true
}

@test "a reviewer spawned with a model option other than its pin draws the advisory on stderr and as additionalContext" {
  run_hook "const r = await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', model: 'tier-light'});"
  local note context
  note="$(get_note)"
  context="$(jq -r '.hookSpecificOutput | select(.hookEventName == "PreToolUse") | .additionalContext' <<<"${output}" 2>/dev/null || true)"
  # The context is the whole stderr: this script also draws the completion-channel note, and every
  # note of the call now reaches the model, not the spawn-model one alone.
  [[ "${status}" -eq 0 && "${note}" == *"glass-atrium-qa-code-reviewer with model 'tier-light', while its frontmatter pins 'tier-heavy'"* ]] \
    && [[ "${context}" == "${stderr}" && "${context}" == *"${note}"* ]] && grep -q 'advisory=[^[:space:]]*spawn-model' "${TRACE_LOG}" || {
    echo "exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
}

@test "a planner or debugger with no pin, or with an option that is not a literal, draws the advisory" {
  run_hook "await agent('plan it', {agentType: 'glass-atrium-intel-planner', model: 'tier-light'});
await agent('glass-atrium-qa-debugger', {goal: 'diagnose', model: chosenTier});"
  local note
  note="$(get_note)"
  [[ "${status}" -eq 0 && "${note}" == *"glass-atrium-intel-planner with model 'tier-light', while it has no frontmatter pin"* ]] \
    && [[ "${note}" == *"glass-atrium-qa-debugger with model (an expression)"* ]] || {
    echo "exit ${status}; stderr: ${stderr}"
    return 1
  }
}

@test "an option handed to the call by any route draws the advisory, whatever stands beside it" {
  local row name script
  local -a rows=(
    "after a schema that has a model field|await agent('glass-atrium-qa-code-reviewer', {schema: {properties: {model: 'string'}}, model: 'tier-light'});"
    "spread in by a condition|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', ...(light ? {model: 'tier-light'} : {})});"
    "merged in by a call|await agent('glass-atrium-qa-code-reviewer', Object.assign({goal: 'judge'}, {model: 'tier-light'}));"
    "picked from a table that is spread in|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', ...{light: {model: 'tier-light'}}[tier]});"
    "picked from a table that is the argument|await agent('glass-atrium-qa-code-reviewer', {light: {model: 'tier-light'}}[tier]);"
    "picked from a table by a call|await agent('glass-atrium-qa-code-reviewer', getOptions({light: {model: 'tier-light'}}, tier));"
    "inherited from an object under __proto__|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', __proto__: {model: 'tier-light'}});"
    "inherited from a quoted key that spells __proto__ with an escape|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', '\\x5f_proto__': {model: 'tier-light'}});"
    "between patterns that hold a lone brace|await agent('glass-atrium-qa-code-reviewer', {open: /{/, model: 'tier-light', close: /}/});"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name script <<<"${row}"
    run_hook "${script}"
    [[ "${status}" -eq 0 && "$(get_note)" == *"with model 'tier-light'"* && "${stderr}" != *"with model 'string'"* ]] || {
      echo "${name}: exit ${status}; stderr: ${stderr}"
      return 1
    }
  done
}

@test "spawns the advisory does not cover stay silent on stderr and in the model's context" {
  local row name script
  local -a rows=(
    "option equal to the pin|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', model: 'TIER-HEAVY'});"
    "light stage on a research type|await agent('collect', {agentType: 'glass-atrium-intel-researcher', model: 'tier-light'});"
    "reviewer with no model option|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge'});"
    "schema property named model|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', schema: {properties: {model: {type: 'string'}}}});"
    "schema field named model with a plain value|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', schema: {type: 'object', properties: {model: 'string', verdict: 'string'}}});"
    "data key named model inside a list|await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', context: [{data: {model: cfg.name}}]});"
    "commented-out spawn|// await agent('glass-atrium-qa-code-reviewer', {model: 'tier-light'});"
    "spawn quoted inside a string|log(\"agent('glass-atrium-qa-code-reviewer', {model: 'tier-light'})\");"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name script <<<"${row}"
    run_hook "${script}"
    [[ "${status}" -eq 0 && -z "$(get_note)" && "${output}" != *"ADVISORY (spawn model"* ]] || {
      echo "${name}: exit ${status}; stdout: ${output}; stderr: ${stderr}"
      return 1
    }
  done
}

@test "an unreadable registry leaves the advisory silent" {
  rm -- "${WORKFLOW_GATE_REGISTRY_FILE}"
  run_hook "await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', model: 'tier-light'});"
  [[ "${status}" -eq 0 && -z "$(get_note)" && "${output}" != *"ADVISORY (spawn model"* ]] || {
    echo "exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
}

@test "lint prints the advisory on stderr only and still exits 0" {
  run_lint "await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', model: 'tier-light'});"
  [[ "${status}" -eq 0 && -n "$(get_note)" && -z "${output}" && ! -s "${TRACE_LOG}" ]] || {
    echo "exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
}
