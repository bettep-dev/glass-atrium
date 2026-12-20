#!/usr/bin/env bats
# workflow-gate-nul-script.bats — the workflow gate reads a script that holds NUL characters as the
# characters that run.
#
# bash drops a NUL from a command substitution. The gate holds the script in a variable, so the text
# it judged closed up around each NUL: a slash, a NUL and a star were read as the start of a comment
# and whatever stood inside was not judged, and a name split by a NUL was read as the whole name.
# Each NUL is now turned into U+001A before bash reads it, on the hook path and in the --lint
# preview alike, so one character stays one character.
#
# Hermetic: a refused loopback port for the monitor, a trace log in the test's temp dir.

bats_require_minimum_version 1.5.0

HOOK_SH="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)/enforce-workflow-verify-stage.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-workflow-verify-stage.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
  export WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}"
}

# The hook over a Workflow envelope whose script is $1 with every `@` turned into a NUL character.
# The NUL is written as the JSON escape, which is how it reaches a hook.
run_hook_with_nuls() {
  jq -nc --arg s "$1" '{tool_name:"Workflow",tool_input:{script:($s | gsub("@"; "\u0001"))}}' \
    | sed 's/\\u0001/\\u0000/g' >"${BATS_TEST_TMPDIR}/payload.json"
  grep -q '\\u0000' "${BATS_TEST_TMPDIR}/payload.json" || {
    echo "the payload holds no NUL escape" >&2
    return 1
  }
  run bash -c 'bash "$1" <"$2" 2>&1' _ "${HOOK_SH}" "${BATS_TEST_TMPDIR}/payload.json"
}

# The --lint preview of a file whose text is $1 with every `@` turned into a NUL byte.
run_lint_with_nuls() {
  printf '%s' "$1" | tr '@' '\000' >"${BATS_TEST_TMPDIR}/script.js"
  run bash -c 'bash "$1" --lint "$2" 2>&1' _ "${HOOK_SH}" "${BATS_TEST_TMPDIR}/script.js"
}

last_field() {
  tail -n 1 "${TRACE_LOG}" | tr '\t' '\n' | sed -n "s/^${1}=//p"
}

readonly HIDDEN_SPAWN="/@* note
agent('glass-atrium-dev-nestjs',{goal:'implement'})
*@/"

@test "nul: a spawn between comment marks that a NUL splits is still read as a spawn" {
  run_hook_with_nuls "${HIDDEN_SPAWN}"
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "$(last_field dev)" == "yes" ]] || { echo "the spawn was not read: $(tail -n 1 "${TRACE_LOG}")" >&2; return 1; }
  [[ "$(last_field verdict)" == block-* ]] || { echo "traced as $(last_field verdict)" >&2; return 1; }
  [[ "${output}" == *"] WARNING ("* ]] || { echo "no warning: ${output:0:300}" >&2; return 1; }
}

@test "nul: the same text with real comment marks is a comment (the control)" {
  run_hook_with_nuls "${HIDDEN_SPAWN//@/}@"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_field dev)" == "no" ]] || { echo "a commented spawn was read: $(tail -n 1 "${TRACE_LOG}")" >&2; return 1; }
  [[ "$(last_field verdict)" == "pass" ]] || { echo "traced as $(last_field verdict)" >&2; return 1; }
}

@test "nul: an agent name that a NUL splits is not read as the whole name" {
  run_hook_with_nuls "agent('glass-atrium-dev@-nestjs',{goal:'implement'})"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_field dev)" == "no" ]] || { echo "read as a DEV spawn: $(tail -n 1 "${TRACE_LOG}")" >&2; return 1; }
}

@test "nul: the trace records the script's full length, the NUL characters counted" {
  run_hook_with_nuls "log('a@b@c')"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_field script_len)" == "12" ]] || { echo "script_len=$(last_field script_len)" >&2; return 1; }
}

@test "nul: the --lint preview of a file reads the split comment marks the way the hook does" {
  run_lint_with_nuls "${HIDDEN_SPAWN}"
  [[ "${status}" -eq 1 ]] || { echo "lint status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"] WARNING ("* ]] || { echo "no warning: ${output:0:300}" >&2; return 1; }
  [[ "${output}" != *"ignored null byte"* ]] || { echo "bash dropped a NUL: ${output:0:300}" >&2; return 1; }
}

@test "nul: the --lint preview on stdin reads them the same way" {
  printf '%s' "${HIDDEN_SPAWN}" | tr '@' '\000' >"${BATS_TEST_TMPDIR}/script.js"
  run bash -c 'bash "$1" --lint <"$2" 2>&1' _ "${HOOK_SH}" "${BATS_TEST_TMPDIR}/script.js"
  [[ "${status}" -eq 1 ]] || { echo "lint status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"] WARNING ("* ]] || return 1
}

@test "nul: a script with no NUL is read exactly as before" {
  run bash -c '
    payload="$(jq -n --arg s "$1" '\''{tool_name:"Workflow",tool_input:{script:$s}}'\'')"
    printf "%s" "${payload}" | bash "$2" 2>&1
  ' _ "pipeline(agent('glass-atrium-dev-shell'));" "${HOOK_SH}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "$(last_field dev)" == "yes" && "$(last_field script_len)" == "42" ]] || {
    echo "$(tail -n 1 "${TRACE_LOG}")" >&2
    return 1
  }
}
