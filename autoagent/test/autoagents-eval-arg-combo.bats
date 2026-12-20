#!/usr/bin/env bats
# autoagents-eval.sh headless arg-combo suite (F1 plan pins E1/E2, AC10/AC12).
# The eval sibling's call is safe as it stands: its cwd is an owned dir and its tool list is
# Write-less, so the /tmp settings-injection vector is absent. These rows run the script against a
# claude that records what it was started with, so a change of the call or of its cwd fails here.
#
# Hermetic: a per-test fake HOME supplies the agents dir, the path guard and the preflight and
# config stubs; the recording claude answers PASS. No real CLI, auth or spend (AC12 keeps the
# probe against a real CLI a manual procedure). The script's own daily log stays in /tmp.
#
# Assertion idiom: `[[ ... ]] || return 1`. @test bodies run under errexit, but a
# bare non-final `[[ ]]` is exempt under macOS bash 3.2.57 and DOES gate from bash
# 4.4 onward (measured 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15; CI runs 5.3.9, bats 1.13.0
# on both operational legs — bash is the variable, not bats), so every assertion is
# routed through `|| return 1` to gate on both legs.
#
# Run via: bats autoagent/test/autoagents-eval-arg-combo.bats
# Requires: bats >= 1.5.0, bash 3.2+

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/autoagents-eval.sh"

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "autoagents-eval.sh absent"
  command -v git >/dev/null 2>&1 || skip "git not on PATH"
  FAKE_HOME="${BATS_TEST_TMPDIR}/home"
  AGENTS="${FAKE_HOME}/.claude/agents"
  mkdir -p "${AGENTS}" "${FAKE_HOME}/.glass-atrium/scripts/lib"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${FAKE_HOME}/.glass-atrium/scripts/lib/path-guard.sh"
  printf '%s\n' 'llm_preflight() { echo "stub preflight ok"; }' \
    >"${FAKE_HOME}/.glass-atrium/scripts/llm-preflight.sh"
  printf '%s\n' 'atrium_resolve_worker_model() { printf "stub-model"; }' \
    >"${FAKE_HOME}/.glass-atrium/scripts/lib/atrium-config.sh"
  ARGV_LOG="${BATS_TEST_TMPDIR}/claude-argv"
  CWD_LOG="${BATS_TEST_TMPDIR}/claude-cwd"
  # the recording claude: each argument ended by U+001E (the prompt holds line breaks), then the
  # directory it was started in, then a PASS in the prompt's own layout
  CLAUDE_STUB="${FAKE_HOME}/claude-stub"
  printf '%s\n' '#!/usr/bin/env bash' \
    "printf '%s\\036' \"\$@\" >'${ARGV_LOG}'" \
    "pwd -P >'${CWD_LOG}'" \
    "printf '%s\\n' 'RESULT: PASS' 'FILES_CHECKED: probe.md' 'ISSUES:' 'None' 'SUMMARY: probe run'" \
    >"${CLAUDE_STUB}"
  chmod +x "${CLAUDE_STUB}"
  git -C "${AGENTS}" init -q
  printf 'x\n' >"${AGENTS}/probe.md"
}

# run_eval — the whole script against the sandbox, in the runner's single-file mode.
run_eval() {
  run --separate-stderr env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}" --unstaged probe.md
}

# has_argument TEXT — whether the recorded call carries TEXT as one whole argument.
has_argument() {
  LC_ALL=C awk -v want="${1}" 'BEGIN { RS = "\036"; found = 1 } $0 == want { found = 0 } END { exit found }' "${ARGV_LOG}"
}

# get_value FLAG — the argument that follows FLAG in the recorded call.
get_value() {
  LC_ALL=C awk -v flag="${1}" 'BEGIN { RS = "\036" } take { print; exit } $0 == flag { take = 1 }' "${ARGV_LOG}"
}

@test "the eval call hands claude the three read tools and no write tool (pin E1)" {
  run_eval
  [[ "${status}" -eq 0 && "${output}" == "RESULT: PASS"* ]] || { echo "status ${status}: ${output:0:200} ${stderr}"; return 1; }
  [[ "$(get_value --tools)" == "Read,Glob,Grep" ]] || { echo "--tools: $(get_value --tools)"; return 1; }
  [[ "$(get_value --allowedTools)" == "Read,Glob,Grep" ]] || { echo "--allowedTools: $(get_value --allowedTools)"; return 1; }
  # no tool list in the call (letters and commas alone, so never the prompt) names a tool that writes or runs
  ! LC_ALL=C awk 'BEGIN { RS = "\036" } /^[A-Za-z,]+$/ && /(Write|Edit|Bash)/ { hit = 1 } END { exit !hit }' "${ARGV_LOG}" \
    || { echo "a write or shell tool is named in the call"; return 1; }
}

@test "claude is started in the owned agents dir and never in /tmp (pin E1)" {
  local agents_real
  run_eval
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${stderr}"; return 1; }
  agents_real="$(cd -P -- "${AGENTS}" && pwd -P)"
  [[ "$(cat "${CWD_LOG}")" == "${agents_real}" ]] || { echo "cwd: $(cat "${CWD_LOG}")"; return 1; }
}

@test "the header carries the why-this-arg-combo rationale anchor (AC10)" {
  # the one row that reads the script's text: the anchor is a comment, which no run can show
  grep -q 'why this arg combo' "${REAL_SCRIPT}" || return 1
}

@test "the eval call grants no bypass mode and no MCP surface" {
  run_eval
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${stderr}"; return 1; }
  [[ "$(get_value --permission-mode)" == "dontAsk" ]] || { echo "--permission-mode: $(get_value --permission-mode)"; return 1; }
  has_argument --strict-mcp-config || { echo "no --strict-mcp-config"; return 1; }
  ! has_argument bypassPermissions || { echo "bypassPermissions is an argument"; return 1; }
  ! has_argument --dangerously-skip-permissions || { echo "the skip-permissions flag is an argument"; return 1; }
  ! has_argument --mcp-config || { echo "an MCP config is handed over"; return 1; }
  [[ "$(get_value --setting-sources)" == "project,local" ]] || { echo "--setting-sources: $(get_value --setting-sources)"; return 1; }
  has_argument -p || { echo "not a headless call"; return 1; }
}
