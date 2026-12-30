#!/usr/bin/env bats
# enforce-workflow-verify-stage.sh — the model-facing copy of its WARNING and ADVISORY notes.
#
# The hook exits 0 on every path, and the host shows the model no stderr from a hook that exits 0
# (code.claude.com/docs/en/hooks → "Exit code output"). Every note therefore also leaves as the one
# stdout hookSpecificOutput.additionalContext object. This suite pins that channel:
#   * within the byte budget the context is the stderr text, note for note;
#   * above it every note is its short form (same tag, the fix, the cited document) plus one closing
#     line, and the context stays within the budget whatever the budget is;
#   * stderr, the exit code and the trace line do not depend on the budget;
#   * --lint prints nothing on stdout and keeps its exit codes;
#   * under hooks/dispatch-pretooluse.sh the same note arrives, once, beside a sibling hook's block.
# The stderr texts themselves are pinned by the sibling suites; none is restated here.
#
# Hermetic: registry, agents dir and monitor documents are fixtures under BATS_TEST_TMPDIR, and the
# dispatcher rows run with their own HOME, data root and temp dir.
#
# BATS GATING NOTE: a mid-body `[[ ]]` gates on Linux bash 5 but not on macOS bash 3.2 — every
# assertion carries `|| return 1` or `|| { …; return 1; }`.

bats_require_minimum_version 1.5.0

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/enforce-workflow-verify-stage.sh"
DISPATCH_SH="${HOOKS_DIR}/dispatch-pretooluse.sh"
# The hook's default budget, in bytes; the closing line of a shortened context states it.
BUDGET=8000

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}"
  # Port 9 on loopback refuses → the monitor walks fail open unless a test serves the fixture dir.
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export WORKFLOW_GATE_AGENTS_DIR="${BATS_TEST_TMPDIR}/agents"
  export WORKFLOW_GATE_REGISTRY_FILE="${BATS_TEST_TMPDIR}/agent-registry.json"
  unset WORKFLOW_GATE_CONTEXT_BUDGET_BYTES
  mkdir -p "${WORKFLOW_GATE_AGENTS_DIR}"
  printf '%s\n' '{"agents": {"glass-atrium-qa-code-reviewer": {"phase": "review"}}}' >"${WORKFLOW_GATE_REGISTRY_FILE}"
  printf -- '---\nname: glass-atrium-qa-code-reviewer\nmodel: tier-heavy\n---\nBody.\n' \
    >"${WORKFLOW_GATE_AGENTS_DIR}/glass-atrium-qa-code-reviewer.md"
  FIXTURE_DIR="${BATS_TEST_TMPDIR}/clauded-docs"
  mkdir -p "${FIXTURE_DIR}"
  # 106 is a planner plan at doc_review that supersedes 101: a revision that has not started.
  jq -n '{id:101, author:"glass-atrium-intel-planner", doc_status:"doc_review", supersedes_id:null}' >"${FIXTURE_DIR}/101"
  jq -n '{id:106, author:"glass-atrium-intel-planner", doc_status:"doc_review", supersedes_id:101}' >"${FIXTURE_DIR}/106"
}

use_fixture_monitor() {
  command -v curl >/dev/null 2>&1 || skip "curl not on PATH"
  export WORKFLOW_GATE_MONITOR_URL="file://${FIXTURE_DIR}"
}

# Hook mode over a Workflow envelope wrapping $1; stdout and stderr kept apart. $2.. = env assignments.
run_hook() {
  local script="${1}"
  shift
  run --separate-stderr env "$@" bash -c '
    payload="$(jq -n --arg s "$1" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | "$2"
  ' _ "${script}" "${HOOK_SH}"
}

run_lint() {
  run --separate-stderr bash -c 'printf "%s" "$1" | "$2" --lint' _ "${1}" "${HOOK_SH}"
}

# The additionalContext of the one stdout object; fails when stdout is not exactly one PreToolUse object.
get_context() {
  local lines
  lines="$(printf '%s\n' "${1}" | grep -c '')"
  [[ "${lines}" -eq 1 ]] || return 1
  printf '%s' "${1}" | jq -er '.hookSpecificOutput | select(.hookEventName == "PreToolUse") | .additionalContext'
}

# The note tags of a text, one per line, in order: "[hook] WARNING (name)" / "[hook] ADVISORY (name, non-blocking)".
get_tags() {
  printf '%s\n' "${1}" | grep -oE '^\[enforce-workflow-verify-stage\] (WARNING|ADVISORY) \([^)]*\)' || true
}

get_bytes() {
  local bytes
  bytes="$(printf '%s' "${1}" | wc -c)"
  printf '%s' "${bytes//[[:space:]]/}"
}

# A DEV workflow that passes every check, with $1 spliced in as its entry and close lines.
dev_script() {
  printf '%s\n' "/* [AGENT-COMPOSITION]
verify: glass-atrium-qa-code-reviewer, glass-atrium-dev-nestjs
impl: glass-atrium-dev-nestjs
[/AGENT-COMPOSITION] */" \
    "${1}" \
    "log('[SIZE-EST] bundles=1 tool_uses~=10 — one file');" \
    "log('[SCOPE] files=src/a.ts · deliverable=feature · out=none');" \
    "parallel(agent('glass-atrium-qa-code-reviewer',{goal:'judge'}),agent('glass-atrium-dev-nestjs',{goal:'feasible'}));" \
    "agent('glass-atrium-dev-nestjs',{goal:'implement'});"
}

# A DEV workflow that trips one cause warning and many advisories: over the default budget in full.
many_notes_script() {
  printf '%s\n' \
    "log('plan-ref: clauded-docs/106');" \
    "log('[SIZE-EST] units=3 bundles=1 tool_uses~=99 — one large delegation');" \
    "const review = await agent('glass-atrium-qa-code-reviewer', {goal: 'judge the plan', model: 'tier-light'});" \
    "const items = review ? review.items : [];" \
    "const built = await agent('build it', {agentType: 'glass-atrium-dev-shell', schema: {type: 'object', properties: {summary: {type: 'string', maxLength: 100}}}});"
}

@test "within the budget each note reaches the model as its full text, equal to stderr" {
  use_fixture_monitor
  local -a rows=(
    "cause warning with the entry addendum|WARNING (missing composition declaration)|const r = await agent('glass-atrium-dev-shell', {goal: 'build'});"
    "entry-miss warning|WARNING (entry-miss)|$(dev_script "")"
    "resilience|ADVISORY (resilience, non-blocking)|const r = await agent('glass-atrium-intel-researcher', {goal: 'survey', schema: {type: 'object', properties: {completion_block: {type: 'string'}}}});"
    "schema-cap|ADVISORY (schema-cap, non-blocking)|const r = await agent('glass-atrium-intel-researcher', {goal: 'survey', schema: {type: 'object', properties: {notes: {type: 'string', maxLength: 100}, completion_block: {type: 'string'}}}}).catch(() => null);"
    "completion channel absent|ADVISORY (completion channel absent, non-blocking)|const r = await agent('glass-atrium-intel-researcher', {goal: 'survey'});"
    "close token|ADVISORY (close token, non-blocking)|$(dev_script "log('plan-ref: clauded-docs/100');")"
    "first-link question|ADVISORY (first-link question, non-blocking)|$(dev_script "log('plan-ref: clauded-docs/106'); log('[PLAN-CLOSE] in-script');")"
    "implementing stage|ADVISORY (implementing stage, non-blocking)|$(dev_script "log('plan-ref: clauded-docs/106'); log('[PLAN-CLOSE] in-script');")"
    "spawn model|ADVISORY (spawn model, non-blocking)|const r = await agent('glass-atrium-qa-code-reviewer', {goal: 'judge', model: 'tier-light'});"
  )
  local row name tag script context
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    row="${row#*|}"
    tag="${row%%|*}"
    script="${row#*|}"
    run_hook "${script}"
    [[ "${status}" -eq 0 && "${stderr}" == *"] ${tag}: "* ]] || {
      echo "${name}: exit ${status}, stderr lacks the note -- ${stderr}"
      return 1
    }
    context="$(get_context "${output}")" || {
      echo "${name}: stdout is not one PreToolUse additionalContext object -- ${output}"
      return 1
    }
    [[ "${context}" == "${stderr}" ]] || {
      echo "${name}: context differs from stderr -- context: ${context} -- stderr: ${stderr}"
      return 1
    }
    (($(get_bytes "${context}") <= BUDGET)) || {
      echo "${name}: context is $(get_bytes "${context}") bytes, over ${BUDGET}"
      return 1
    }
  done
}

@test "a call that prints no note prints nothing on stdout" {
  run_hook "$(dev_script "log('plan-ref: clauded-docs/100'); log('[PLAN-CLOSE] in-script');")"
  [[ "${status}" -eq 0 && -z "${output}" && -z "${stderr}" ]] || {
    echo "compliant DEV script: exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
  run --separate-stderr bash -c 'printf "%s" "$1" | "$2"' _ '{"tool_name":"Workflow","tool_input":{}}' "${HOOK_SH}"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "envelope with no script: exit ${status}; stdout: ${output}"
    return 1
  }
  run --separate-stderr bash -c 'printf "%s" "$1" | "$2"' _ \
    '{"tool_name":"Bash","tool_input":{"script":"await agent(\"glass-atrium-dev-shell\", {})"}}' "${HOOK_SH}"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "another tool: exit ${status}; stdout: ${output}"
    return 1
  }
}

@test "over the budget every note is its short form with the same tag, and the context stays within the budget" {
  use_fixture_monitor
  local script context full_stderr tags count closing
  script="$(many_notes_script)"
  # A second budget gives the stderr to compare against: the budget must not reach stderr.
  run_hook "${script}" WORKFLOW_GATE_CONTEXT_BUDGET_BYTES=10000
  full_stderr="${stderr}"
  [[ "${status}" -eq 0 ]] || return 1
  # In full these notes are over the host's own 10,000 cap, not only over the default budget.
  (($(get_bytes "${full_stderr}") > 10000)) || {
    echo "fixture too small: the full notes are $(get_bytes "${full_stderr}") bytes"
    return 1
  }
  (($(get_bytes "$(get_context "${output}")") <= 10000)) || return 1
  tags="$(get_tags "${full_stderr}")"
  count="$(printf '%s\n' "${tags}" | grep -c '')"
  ((count >= 10)) || {
    echo "fixture fired ${count} notes, expected at least 10 -- ${tags}"
    return 1
  }

  run_hook "${script}"
  [[ "${status}" -eq 0 && "${stderr}" == "${full_stderr}" ]] || {
    echo "the budget changed stderr or the exit code (exit ${status})"
    return 1
  }
  context="$(get_context "${output}")" || {
    echo "stdout is not one PreToolUse additionalContext object -- ${output}"
    return 1
  }
  (($(get_bytes "${context}") <= BUDGET)) || {
    echo "shortened context is $(get_bytes "${context}") bytes, over ${BUDGET}"
    return 1
  }
  [[ "$(get_tags "${context}")" == "${tags}" ]] || {
    echo "short forms carry other tags than stderr -- context: $(get_tags "${context}") -- stderr: ${tags}"
    return 1
  }
  closing="${context##*$'\n'}"
  [[ "${closing}" == "[enforce-workflow-verify-stage] ${count} note(s) above are shortened to fit this hook's ${BUDGET}-byte context budget. "*"--lint "* ]] || {
    echo "closing line: ${closing}"
    return 1
  }
  # Long-form-only passages stay on stderr; each short form names its fix.
  [[ "${full_stderr}" == *"DELIBERATE NON-FLAGS"* && "${context}" != *"DELIBERATE NON-FLAGS"* ]] || return 1
  [[ "${full_stderr}" == *"COPY-PASTE SCAFFOLD"* && "${context}" != *"COPY-PASTE SCAFFOLD"* ]] || return 1
  [[ "$(printf '%s\n' "${context}" | grep -c 'FIX')" -eq "${count}" ]] || {
    echo "not every short form names a fix -- ${context}"
    return 1
  }
  grep -q 'verdict=block-nodecl' "${TRACE_LOG}" || return 1
  [[ "$(grep -c '' "${TRACE_LOG}")" -eq 2 ]] || return 1
}

@test "a budget too small for every short form leaves whole notes out and says how many" {
  local script context tags count closing kept left
  script="$(many_notes_script)"
  run_hook "${script}" WORKFLOW_GATE_CONTEXT_BUDGET_BYTES=2000
  [[ "${status}" -eq 0 ]] || return 1
  tags="$(get_tags "${stderr}")"
  count="$(printf '%s\n' "${tags}" | grep -c '')"
  context="$(get_context "${output}")" || {
    echo "stdout is not one PreToolUse additionalContext object -- ${output}"
    return 1
  }
  (($(get_bytes "${context}") <= 2000)) || {
    echo "context is $(get_bytes "${context}") bytes, over 2000"
    return 1
  }
  closing="${context##*$'\n'}"
  [[ "${closing}" =~ \]\ ([0-9]+)\ note\(s\)\ above\ are\ shortened\ to\ fit\ this\ hook\'s\ 2000-byte\ context\ budget,\ and\ ([0-9]+)\ more\ did\ not\ fit\ at\ all\. ]] || {
    echo "closing line: ${closing}"
    return 1
  }
  kept="${BASH_REMATCH[1]}"
  left="${BASH_REMATCH[2]}"
  ((kept >= 1 && left >= 1 && kept + left == count)) || {
    echo "kept ${kept} + left out ${left} != ${count} notes on stderr"
    return 1
  }
  [[ "$(get_tags "${context}")" == "$(printf '%s\n' "${tags}" | head -n "${kept}")" ]] || {
    echo "the kept notes are not the first ${kept} of stderr -- $(get_tags "${context}")"
    return 1
  }
}

@test "a budget override outside 2000..10000 falls back to the default" {
  local script expected value
  script="$(many_notes_script)"
  run_hook "${script}"
  expected="${output}"
  [[ "${status}" -eq 0 && "${expected}" == *"${BUDGET}-byte context budget"* ]] || return 1
  for value in 0 50 1999 10001 20000 abc -5 ''; do
    run_hook "${script}" "WORKFLOW_GATE_CONTEXT_BUDGET_BYTES=${value}"
    [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] || {
      echo "override '${value}': exit ${status}; stdout: ${output}"
      return 1
    }
  done
}

@test "lint prints the same stderr, nothing on stdout, and keeps its exit codes" {
  local row name want script hook_stderr
  local -a rows=(
    "cause warning|1|$(many_notes_script)"
    "advisories only|0|const r = await agent('glass-atrium-intel-researcher', {goal: 'survey'});"
    "no note|0|$(dev_script "log('plan-ref: clauded-docs/100'); log('[PLAN-CLOSE] in-script');")"
  )
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    row="${row#*|}"
    want="${row%%|*}"
    script="${row#*|}"
    run_hook "${script}"
    hook_stderr="${stderr}"
    [[ "${status}" -eq 0 ]] || return 1
    : >"${TRACE_LOG}"
    run_lint "${script}"
    [[ "${status}" -eq "${want}" && -z "${output}" && "${stderr}" == "${hook_stderr}" && ! -s "${TRACE_LOG}" ]] || {
      echo "${name}: lint exit ${status} (want ${want}); stdout: ${output}; stderr: ${stderr}"
      return 1
    }
  done
}

# A dispatcher run with its own HOME, data root and temp dir, the machine gate off: the load of this machine would
# decide a row; $1 = the Workflow script.
run_dispatcher() {
  local box="${BATS_TEST_TMPDIR}/dispatch"
  mkdir -p "${box}/home" "${box}/data" "${box}/tmp" "${box}/cwd"
  run --separate-stderr env HOME="${box}/home" GA_DATA_ROOT="${box}/data" TMPDIR="${box}/tmp" GA_MACHINE_GATE_OFF=1 bash -c '
    cd "$3" || exit 97
    payload="$(jq -n --arg s "$1" '\''{session_id:"s1",hook_event_name:"PreToolUse",tool_name:"Workflow",cwd:"/",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | "$2"
  ' _ "${1}" "${DISPATCH_SH}" "${box}/cwd"
}

@test "dispatcher: the note arrives through dispatch-pretooluse.sh as it does from the hook alone" {
  [[ -x "${DISPATCH_SH}" ]] || skip "dispatch-pretooluse.sh not found: ${DISPATCH_SH}"
  local script="const r = await agent('glass-atrium-dev-shell', {goal: 'build'});" direct
  run_hook "${script}"
  direct="$(get_context "${output}")" || return 1
  [[ "${direct}" == *"] WARNING (missing composition declaration): "*"] ADVISORY (scope declaration, non-blocking): "* ]] || return 1
  run_dispatcher "${script}"
  [[ "${status}" -eq 0 && "$(get_context "${output}")" == "${direct}" ]] || {
    echo "dispatcher exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
  [[ "$(jq -r '.hookSpecificOutput.permissionDecision // "none"' <<<"${output}")" == "none" ]] || return 1
}

@test "dispatcher: a sibling hook's block keeps its decision and reason, and the note rides along once" {
  [[ -x "${DISPATCH_SH}" ]] || skip "dispatch-pretooluse.sh not found: ${DISPATCH_SH}"
  # The template-literal lint blocks this script (exit 2); the verify-stage hook only notes it.
  local script direct
  script="const r = await agent('glass-atrium-dev-shell', {goal: \`all \${arr[@]}\`});"
  run_hook "${script}"
  [[ "${status}" -eq 0 ]] || return 1
  direct="$(get_context "${output}")" || return 1
  run_dispatcher "${script}"
  [[ "${status}" -eq 0 ]] || {
    echo "dispatcher exit ${status}; stdout: ${output}; stderr: ${stderr}"
    return 1
  }
  [[ "$(jq -r '.hookSpecificOutput.permissionDecision' <<<"${output}")" == "deny" ]] || {
    echo "decision: ${output}"
    return 1
  }
  [[ "$(jq -r '.hookSpecificOutput.permissionDecisionReason' <<<"${output}")" == *"lint-workflow-template-literal"* ]] || return 1
  [[ "$(jq -r '.hookSpecificOutput.permissionDecisionReason' <<<"${output}")" != *"enforce-workflow-verify-stage"* ]] || return 1
  [[ "$(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}")" == "${direct}" ]] || {
    echo "context under a block: $(jq -r '.hookSpecificOutput.additionalContext' <<<"${output}") -- direct: ${direct}"
    return 1
  }
}
