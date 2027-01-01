#!/usr/bin/env bats
# spawn-registered-type.bats — the injector slot, the rule-part slots and the budget hook handle a
# registered agent started as a named teammate under its registered type.
#
# The start event of such a spawn carries the teammate's name as its agent type; the registered type
# is in the Agent call before the start and in the spawn's sidecar file (customAgentType), which the
# host writes after the start hooks. hooks/lib/spawn_type.py is the one derivation, and these rows
# drive it through the hook on the call (telemetry-activation.sh), the injector slot
# (inject-scope-rules.sh), a rule-part slot (inject-scope-part-01.sh) and the budget hook
# (advisory-subagent-budget.sh). The recorder's use of the same owner is covered by
# track-outcome-agent-identity.bats; the owner's own rows are in test_spawn_type.py.
#
# Isolation: HOME and GA_DATA_ROOT are sandboxed, CLAUDE_CONFIG_DIR is unset, the registry, the
# agents directory and the rule file are fixtures under the sandbox HOME, the overage writer and curl
# are stubs.

# `run --separate-stderr` keeps a hook's JSON stdout parseable.
bats_require_minimum_version 1.5.0

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."

REGISTERED="glass-atrium-dev-shell"
TEAMMATE="seat-one"
AGENT_ID="a1b2c3d4e5f60718"
SESSION_ID="sess-0001"
RULE_NEEDLE="RULE-NEEDLE-dev-shell-scope-body"
CLAUSE_NEEDLE="CLAUSE-NEEDLE-rostered-block"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/ga"
  unset CLAUDE_CONFIG_DIR
  ROOT="${HOME}/.glass-atrium"
  SUBAGENTS="${HOME}/.claude/projects/proj/${SESSION_ID}/subagents"
  SIDECAR="${SUBAGENTS}/agent-${AGENT_ID}.meta.json"
  TYPE_LOG="${GA_DATA_ROOT}/logs/spawn-type.diag.log"
  MANIFEST_LOG="${GA_DATA_ROOT}/logs/inject-scope-rules.manifest.log"
  CHUNK_SINK="${BATS_TEST_TMPDIR}/chunk.diag.log"
  mkdir -p "${ROOT}/agents" "${ROOT}/scoped" "${SUBAGENTS}" "${GA_DATA_ROOT}/data/learning/canary"
  jq -nc --arg a "${REGISTERED}" \
    '{agents: {($a): {rules: {scope: "scoped/dev-shell.md"}, tools: ["Read"]}}}' \
    >"${ROOT}/agent-registry.json"
  printf '%s\n' '---' 'maxTurns: 37' '---' >"${ROOT}/agents/${REGISTERED}.md"
  printf '# dev shell\n\n## Section\n\n%s\n' "${RULE_NEEDLE}" >"${ROOT}/scoped/dev-shell.md"
  # A salt alone gives the spawn an arm; delivery of a canary text is not what these rows measure.
  printf '{"salt": 7}\n' >"${GA_DATA_ROOT}/data/learning/canary/${REGISTERED}.json"
  # A roster-gated block of the injector slot, whose roster does not hold ${REGISTERED}.
  mkdir -p "${ROOT}/rules/glass-atrium"
  printf '%s\n' '<!-- AGENT-INJECT:WIKI-UNTRUSTED:START -->' "${CLAUSE_NEEDLE}" '<!-- AGENT-INJECT:WIKI-UNTRUSTED:END -->' \
    >"${ROOT}/rules/glass-atrium/core-wiki-reference.md"
}

# $1 = agentType, $2 = customAgentType ("" ⇒ null).
write_sidecar() {
  jq -nc --arg at "${1}" --arg ct "${2}" \
    '{agentType: $at, customAgentType: (if $ct == "" then null else $ct end)}' >"${SIDECAR}"
}

# stdout: the start envelope of a spawn whose agent type field is $1.
start_envelope() {
  jq -nc --arg t "${1}" --arg a "${AGENT_ID}" --arg s "${SESSION_ID}" \
    --arg p "${HOME}/.claude/projects/proj/${SESSION_ID}.jsonl" \
    '{hook_event_name: "SubagentStart", agent_type: $t, agent_id: $a, session_id: $s, transcript_path: $p}'
}

# Run hook file $1 with the start envelope for agent type $2 on stdin.
run_start_hook() {
  start_envelope "${2}" >"${BATS_TEST_TMPDIR}/envelope.json"
  run --separate-stderr env \
    INJECT_SCOPE_RULES_AGENTS_DIR="${ROOT}/agents" \
    GA_CHUNK_RULES_ROOT="${ROOT}" GA_CHUNK_SINK="${CHUNK_SINK}" GA_CHUNK_SCOPE_RULES=inline \
    bash "${HOOKS_DIR}/${1}" <"${BATS_TEST_TMPDIR}/envelope.json"
}

# Agent id and sidecar path of the teammate named $1, as the host makes them: the id spells the name.
set_teammate() {
  AGENT_ID="a${1}-0123456789abcdef"
  SIDECAR="${SUBAGENTS}/agent-${AGENT_ID}.meta.json"
}

# Run the hook on the Agent call that starts teammate $1 as agent type $2.
run_call_hook() {
  local shims="${BATS_TEST_TMPDIR}/shims"
  mkdir -p "${shims}"
  printf '#!/bin/bash\nprintf 201\n' >"${shims}/curl"
  chmod +x "${shims}/curl"
  jq -nc --arg n "${1}" --arg t "${2}" --arg s "${SESSION_ID}" \
    '{hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "toolu_01", session_id: $s,
      tool_input: {name: $n, subagent_type: $t, description: "build", prompt: "go"}}' \
    >"${BATS_TEST_TMPDIR}/call.json"
  run env PATH="${shims}:${PATH}" ATRIUM_MONITOR_PORT=19999 \
    bash "${HOOKS_DIR}/telemetry-activation.sh" <"${BATS_TEST_TMPDIR}/call.json"
  assert_eq "${status}" 0 && assert_eq "${output}" ""
}

ctx_of() {
  printf '%s' "${output}" | jq -r '.hookSpecificOutput.additionalContext // ""' 2>/dev/null
}

# Fail unless text $1 holds $2.
assert_has() {
  [[ "${1}" == *"${2}"* ]] || {
    printf 'expected to find [%s] in:\n%s\n' "${2}" "${1:0:1200}" >&2
    return 1
  }
}

# Fail when text $1 holds $2.
assert_lacks() {
  [[ "${1}" != *"${2}"* ]] || {
    printf 'expected NOT to find [%s] in:\n%s\n' "${2}" "${1:0:1200}" >&2
    return 1
  }
}

# Fail unless $1 equals $2. Every assertion here is a helper that returns 1: a bare `[[ ]]` in the
# middle of a test body does not fail it on bash 3.2.
assert_eq() {
  [[ "${1}" == "${2}" ]] || {
    printf 'expected [%s], got [%s]\n' "${2}" "${1}" >&2
    return 1
  }
}

# stdout: the number of lines of file $1 holding $2 (0 for an absent file).
count_lines() {
  local count=""
  [[ -f "${1}" ]] || {
    printf '0\n'
    return 0
  }
  count="$(grep -c -- "${2}" "${1}" || true)"
  printf '%s\n' "${count:-0}"
}

# stdout: the labels of the blocks MANIFEST line $1 says the spawn received, in their order.
get_kept_blocks() {
  local entry labels=""
  local entries
  IFS=';' read -r -a entries <<<"${1#* blocks=}"
  for entry in "${entries[@]}"; do labels+="${labels:+ }${entry%%:*}"; done
  printf '%s\n' "${labels}"
}

# ---------------------------------------------------------------------------
# The host's order: the Agent call, the start hooks, then the sidecar
# ---------------------------------------------------------------------------

@test "a teammate's first start gets its registered type's rules, meter and arm, and the sidecar written after it changes nothing" {
  set_teammate "${TEAMMATE}"
  run_call_hook "${TEAMMATE}" "${REGISTERED}"
  run_start_hook inject-scope-part-01.sh "${TEAMMATE}"
  assert_has "$(ctx_of)" "${RULE_NEEDLE}"
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_has "$(ctx_of)" "37"
  manifest="$(cat "${MANIFEST_LOG}")"
  assert_has "${manifest}" " agent=${REGISTERED} "
  assert_has "${manifest}" " salt_id=7 "
  assert_lacks "${manifest}" " arm=none "

  write_sidecar "${TEAMMATE}" "${REGISTERED}"
  run_start_hook inject-scope-part-01.sh "${TEAMMATE}"
  assert_has "$(ctx_of)" "${RULE_NEEDLE}"
}

@test "a teammate named like another registered type is handled under the type its call asks for" {
  local other="glass-atrium-qa-debugger" registry="${ROOT}/agent-registry.json" listed
  local row name asked delivered wants blocks rules_ctx manifest
  listed="$(jq -c --arg a "${other}" '.agents[$a] = {rules: {scope: "scoped/qa.md"}, tools: ["Read"]}' "${registry}")"
  printf '%s\n' "${listed}" >"${registry}"
  printf '%s\n' '---' 'maxTurns: 53' '---' >"${ROOT}/agents/${other}.md"
  printf '# qa\n\n## Section\n\nRULE-NEEDLE-qa-scope-body\n' >"${ROOT}/scoped/qa.md"
  printf '{"salt": 9}\n' >"${GA_DATA_ROOT}/data/learning/canary/${other}.json"
  local rows=(
    "the call asks for a listed type|${REGISTERED}|${RULE_NEEDLE}|agent=${REGISTERED} |emit meter"
    "the call asks for a type the registry does not list|glass-atrium-not-installed|Scope rules NOT delivered|agent=unknown |emit wiki-untrusted"
  )
  set_teammate "${other}"
  for row in "${rows[@]}"; do
    IFS='|' read -r name asked delivered wants blocks <<<"${row}"
    AGENT_ID+="0" # each row starts an agent of its own
    run_call_hook "${other}" "${asked}"
    run_start_hook inject-scope-part-01.sh "${other}"
    rules_ctx="$(ctx_of)"
    run_start_hook inject-scope-rules.sh "${other}"
    manifest="$(tail -n 1 "${MANIFEST_LOG}")"
    { assert_has "${rules_ctx}" "${delivered}" \
      && assert_lacks "${rules_ctx}" "RULE-NEEDLE-qa-scope-body" \
      && assert_lacks "$(ctx_of)" "53" \
      && assert_has "${manifest}" " ${wants}" \
      && assert_eq "$(get_kept_blocks "${manifest}")" "${blocks}" \
      && assert_lacks "${manifest}" " salt_id=9 "; } || {
      echo "${name}" >&2
      return 1
    }
  done
}

# ---------------------------------------------------------------------------
# Injector slot
# ---------------------------------------------------------------------------

@test "injector: a teammate spawn with a readable sidecar gets its registered type's meter and an arm" {
  write_sidecar "${TEAMMATE}" "${REGISTERED}"
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_has "$(ctx_of)" "maxTurns"
  assert_has "$(ctx_of)" "37"
  manifest="$(cat "${MANIFEST_LOG}")"
  assert_has "${manifest}" " agent=${REGISTERED} "
  assert_has "${manifest}" " salt_id=7 "
  assert_lacks "${manifest}" " arm=none "
  assert_eq "$(count_lines "${TYPE_LOG}" " RESOLVED agent_id=${AGENT_ID} type=${REGISTERED} source=sidecar name=${TEAMMATE}")" 1
}

@test "injector: a teammate spawn with no sidecar yet keeps its name and is counted as unresolved" {
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_has "$(ctx_of)" "[COMPLETION] emit format"
  assert_lacks "$(ctx_of)" "maxTurns"
  manifest="$(cat "${MANIFEST_LOG}")"
  assert_has "${manifest}" " agent=${TEAMMATE} "
  assert_has "${manifest}" " arm=none "
  assert_eq "$(get_kept_blocks "${manifest}")" "emit wiki-untrusted"
  assert_has "$(ctx_of)" "${CLAUSE_NEEDLE}"
  assert_eq "$(count_lines "${TYPE_LOG}" " UNRESOLVED agent_id=${AGENT_ID} reason=enoent name=${TEAMMATE}")" 1
  assert_eq "$(count_lines "${TYPE_LOG}" "spawn-type")" 1
}

@test "injector: a sidecar naming a type the registry does not list changes nothing and is counted" {
  write_sidecar "${TEAMMATE}" "glass-atrium-not-installed"
  printf '%s\n' '---' 'maxTurns: 99' '---' >"${ROOT}/agents/glass-atrium-not-installed.md"
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_lacks "$(ctx_of)" "maxTurns"
  assert_has "$(cat "${MANIFEST_LOG}")" " agent=${TEAMMATE} "
  assert_eq "$(count_lines "${TYPE_LOG}" " UNRESOLVED agent_id=${AGENT_ID} reason=unregistered ")" 1
}

@test "injector: a malformed sidecar changes nothing and is counted" {
  printf '{"customAgentType": "%s"' "${REGISTERED}" >"${SIDECAR}"
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_lacks "$(ctx_of)" "maxTurns"
  assert_eq "$(count_lines "${TYPE_LOG}" " UNRESOLVED agent_id=${AGENT_ID} reason=parse_error ")" 1
}

@test "injector: a teammate name that trims to a registered type is not that type" {
  run_start_hook inject-scope-rules.sh "../${REGISTERED}"
  assert_eq "${status}" 0
  assert_has "$(ctx_of)" "[COMPLETION] emit format"
  assert_lacks "$(ctx_of)" "maxTurns"
  assert_has "$(cat "${MANIFEST_LOG}")" " arm=none "
  assert_eq "$(count_lines "${TYPE_LOG}" " UNRESOLVED agent_id=${AGENT_ID} reason=enoent ")" 1
}

@test "injector: a plain spawn of a registered type is unchanged and writes no type line" {
  run_start_hook inject-scope-rules.sh "${REGISTERED}"
  assert_eq "${status}" 0
  assert_has "$(ctx_of)" "maxTurns"
  assert_has "$(cat "${MANIFEST_LOG}")" " agent=${REGISTERED} "
  assert_eq "$(get_kept_blocks "$(cat "${MANIFEST_LOG}")")" "emit meter"
  assert_eq "$(count_lines "${TYPE_LOG}" "")" 0
}

# ---------------------------------------------------------------------------
# Rule-part slot
# ---------------------------------------------------------------------------

@test "rule part: a teammate spawn with a readable sidecar gets its registered type's scope rules" {
  write_sidecar "${TEAMMATE}" "${REGISTERED}"
  run_start_hook inject-scope-part-01.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_has "$(ctx_of)" "${RULE_NEEDLE}"
  assert_eq "$(count_lines "${CHUNK_SINK}" "NOMEMBERSHIP")" 0
}

@test "rule part: an unresolved teammate spawn gets no rules and its sink row says why" {
  run_start_hook inject-scope-part-01.sh "${TEAMMATE}"
  assert_eq "${status}" 0
  assert_lacks "$(ctx_of)" "${RULE_NEEDLE}"
  assert_has "$(ctx_of)" "Scope rules NOT delivered"
  assert_eq "$(count_lines "${CHUNK_SINK}" "NOMEMBERSHIP agent=${TEAMMATE} no registry entry for agent; registered type unresolved (enoent)")" 1
  # The injector slot owns the type line: a part slot writes none.
  assert_eq "$(count_lines "${TYPE_LOG}" "")" 0
}

@test "start hooks of one spawn share one decision when the sidecar appears between them" {
  run_start_hook inject-scope-part-01.sh "${TEAMMATE}"
  assert_lacks "$(ctx_of)" "${RULE_NEEDLE}"
  write_sidecar "${TEAMMATE}" "${REGISTERED}"
  run_start_hook inject-scope-part-02.sh "${TEAMMATE}"
  assert_lacks "$(ctx_of)" "${RULE_NEEDLE}"
  run_start_hook inject-scope-rules.sh "${TEAMMATE}"
  assert_lacks "$(ctx_of)" "maxTurns"
  assert_has "$(cat "${MANIFEST_LOG}")" " agent=${TEAMMATE} "
  assert_eq "$(count_lines "${TYPE_LOG}" " UNRESOLVED agent_id=${AGENT_ID} reason=enoent ")" 1
}

# ---------------------------------------------------------------------------
# Budget hook
# ---------------------------------------------------------------------------

# Run the budget hook at its 100% crossing for the spawn; the stub writer keeps the row.
run_budget_crossing() {
  local counters="${BATS_TEST_TMPDIR}/counters" stub="${BATS_TEST_TMPDIR}/stub-writer.sh"
  OVERAGE_ROWS="${BATS_TEST_TMPDIR}/writer-rows"
  mkdir -p "${counters}"
  printf '39\n' >"${counters}/${AGENT_ID}"
  printf '#!/bin/bash\ncat >>"%s"\n' "${OVERAGE_ROWS}" >"${stub}"
  chmod +x "${stub}"
  jq -nc --arg a "${AGENT_ID}" --arg s "${SESSION_ID}" '{agent_id: $a, session_id: $s}' \
    >"${BATS_TEST_TMPDIR}/tool-envelope.json"
  run env SUBAGENT_TOOL_BUDGET_DIR="${counters}" SUBAGENT_TOOL_BUDGET_OFF="" SUBAGENT_TOOL_BUDGET="" \
    SUBAGENT_OVERAGE_WRITER="${stub}" \
    bash "${HOOKS_DIR}/advisory-subagent-budget.sh" <"${BATS_TEST_TMPDIR}/tool-envelope.json"
}

@test "budget hook: a teammate spawn's overage is stored under its registered type" {
  write_sidecar "${TEAMMATE}" "${REGISTERED}"
  run_budget_crossing
  assert_eq "${status}" 0
  assert_eq "$(jq -r '.agent_type' "${OVERAGE_ROWS}")" "${REGISTERED}"
}

@test "budget hook: a sidecar whose registered type the registry does not list keeps the spawn's own name" {
  write_sidecar "${TEAMMATE}" "glass-atrium-not-installed"
  run_budget_crossing
  assert_eq "${status}" 0
  assert_eq "$(jq -r '.agent_type' "${OVERAGE_ROWS}")" "${TEAMMATE}"
}

@test "budget hook: an own name that is a registered type is stored as unknown while the spawn's type is not known" {
  write_sidecar "${REGISTERED}" "glass-atrium-not-installed"
  run_budget_crossing
  assert_eq "${status}" 0
  assert_eq "$(jq -r '.agent_type' "${OVERAGE_ROWS}")" "unknown"
}

@test "budget hook: a missing sidecar stores no type" {
  run_budget_crossing
  assert_eq "${status}" 0
  assert_eq "$(jq -r '.agent_type' "${OVERAGE_ROWS}")" "null"
}
