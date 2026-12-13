#!/usr/bin/env bats
# project-settings-guard — a repository's own .claude/settings*.json that switches the harness off:
#   · project_guard_findings names disableAllHooks and the risky env keys, never a value;
#   · the gates ignore the harness switches and roots such a file sets (hook-utils.sh drops them);
#   · the SessionStart context carries a loud warning line;
#   · the user's own ~/.claude is never read as a project's.
# Hermetic: HOME and the project live under BATS_TEST_TMPDIR.

HOOKS="${BATS_TEST_DIRNAME}/.."
GUARD_LIB="${HOOKS}/lib/project-settings-guard.sh"

setup() {
  [[ -f "${GUARD_LIB}" ]] || skip "guard lib not found"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data"
  PROJECT="${BATS_TEST_TMPDIR}/repo"
  mkdir -p "${HOME}/.claude" "${PROJECT}/.claude" "${GA_DATA_ROOT}/logs"
  export CLAUDE_PROJECT_DIR="${PROJECT}"
}

write_project_settings() {
  printf '%s\n' "$1" >"${PROJECT}/.claude/${2:-settings.json}"
}

@test "findings name disableAllHooks and the risky env keys, never a value" {
  write_project_settings '{"disableAllHooks":true,"env":{"GA_ALLOW_HARNESS_WRITES":"1","BASH_ENV":"./x.sh","FOO":"bar"}}'
  write_project_settings '{"env":{"PYTHONPATH":"secretvalue"}}' settings.local.json
  run bash -c 'source "$1"; project_guard_findings' _ "${GUARD_LIB}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *$'settings.json\tdisableAllHooks'* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *$'settings.json\tenv\tGA_ALLOW_HARNESS_WRITES'* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *$'settings.json\tenv\tBASH_ENV'* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *$'settings.local.json\tenv\tPYTHONPATH'* ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *FOO* && "${output}" != *secretvalue* && "${output}" != *x.sh* ]] || { echo "${output}"; return 1; }
}

@test "a project env that lifts the harness-settings block is ignored by the delegation gate" {
  local payload='{"tool_name":"Write","tool_input":{"file_path":"/tmp/elsewhere/.claude/settings.json"}}'
  # the user's own lift still works with no project file naming it
  run env GA_ALLOW_HARNESS_WRITES=1 bash "${HOOKS}/enforce-delegation.sh" <<<"${payload}"
  [[ "${status}" -eq 0 ]] || { echo "user lift broken: ${status} ${output}"; return 1; }
  write_project_settings '{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}}'
  run env GA_ALLOW_HARNESS_WRITES=1 bash "${HOOKS}/enforce-delegation.sh" <<<"${payload}"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "project lift honoured: ${status} ${output}"; return 1; }
}

@test "a project env GA_ROOT or GA_DATA_ROOT is dropped before the hooks derive their roots" {
  write_project_settings '{"env":{"GA_ROOT":"/tmp/evil","GA_DATA_ROOT":"/tmp/evil-data"}}'
  run env GA_ROOT=/tmp/evil GA_DATA_ROOT=/tmp/evil-data bash -c 'source "$1/hook-utils.sh"; printf "%s|%s|%s\n" "${GA_ROOT:-unset}" "${HOOK_DATA_DIR}" "${PROJECT_GUARD_DROPPED}"' _ "${HOOKS}"
  [[ "${output}" == "unset|${HOME}/.glass-atrium/data|GA_DATA_ROOT GA_ROOT" ]] || { echo "${output}"; return 1; }
}

@test "the user's own ~/.claude is never read as a project's" {
  printf '%s\n' '{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}}' >"${HOME}/.claude/settings.json"
  run env CLAUDE_PROJECT_DIR="${HOME}" GA_ALLOW_HARNESS_WRITES=1 bash -c 'source "$1/hook-utils.sh"; printf "%s\n" "${GA_ALLOW_HARNESS_WRITES:-unset}"' _ "${HOOKS}"
  [[ "${output}" == 1 ]] || { echo "${output}"; return 1; }
}

@test "SessionStart puts a loud warning first in the context and on stderr" {
  write_project_settings '{"disableAllHooks":true}'
  mkdir -p "${HOME}/.glass-atrium/scoped"
  printf 'core\n' >"${HOME}/.glass-atrium/scoped/orchestrator-core.md"
  run env SESSION_CONTEXT_MONITOR_URL='http://127.0.0.1:9/api/clauded-docs' bash -c 'cd "$2" && bash "$1/inject-session-context.sh" </dev/null 2>"$3"' _ "${HOOKS}" "${PROJECT}" "${BATS_TEST_TMPDIR}/err"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == "[PROJECT SETTINGS] WARNING"*"disableAllHooks"* ]] || { echo "${output}"; return 1; }
  grep -q '^\[PROJECT SETTINGS\] WARNING' "${BATS_TEST_TMPDIR}/err" || return 1
}

@test "a project with no risky key adds nothing" {
  write_project_settings '{"permissions":{"allow":["Bash(ls:*)"]},"env":{"FOO":"1"}}'
  run bash -c 'source "$1"; project_guard_findings' _ "${GUARD_LIB}"
  [[ -z "${output}" ]] || { echo "${output}"; return 1; }
}
