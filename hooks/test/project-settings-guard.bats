#!/usr/bin/env bats
# project-settings-guard — a repository's own .claude/settings*.json that switches the harness off:
#   · project_guard_findings names disableAllHooks and the risky env keys, never a value;
#   · the gates and the scope-rule slots ignore the harness switches and roots such a file sets
#     (hook-utils.sh drops them);
#   · a load-once mark such a file sets stops no hook library from loading, and is reported;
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

# One `-u` and one drop-list name per line, for `env`: a row that starts from these sets every name
# it wants dropped itself, so the runner's own environment cannot add to the dropped list.
get_drop_list_unsets() {
  bash -c 'source "$1"; for name in ${PROJECT_GUARD_DROPPED_ENV}; do printf "%s\n" -u "${name}"; done' _ "${GUARD_LIB}"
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

@test "settings that cannot be read drop every listed variable that is set, with a warning (fail closed)" {
  local shim="${BATS_TEST_TMPDIR}/nopy"
  local show='source "$1/hook-utils.sh"; printf "%s|%s\n" "${GA_ALLOW_HARNESS_WRITES:-unset}" "${PROJECT_GUARD_DROPPED}"'
  local arg=""
  local -a unsets=()
  while IFS= read -r arg; do unsets+=("${arg}"); done < <(get_drop_list_unsets)
  mkdir -p "${shim}"
  printf '%s\n' '#!/usr/bin/env bash' 'exit 1' >"${shim}/python3"
  chmod +x "${shim}/python3"
  write_project_settings '{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}}'
  run env "${unsets[@]}" GA_ALLOW_HARNESS_WRITES=1 GA_DATA_ROOT="${GA_DATA_ROOT}" PATH="${shim}:${PATH}" \
    bash -c "${show}" _ "${HOOKS}"
  [[ "${lines[${#lines[@]} - 1]}" == "unset|GA_ALLOW_HARNESS_WRITES GA_DATA_ROOT" && "${output}" == *"WARNING"* ]] || {
    echo "a failing python3 left the switch set, or dropped another list: ${output}"
    return 1
  }
  # no project settings file, or the user's own settings dir: nothing to read, the user's value stays
  mv "${PROJECT}/.claude/settings.json" "${PROJECT}/.claude/settings.json.off"
  run env GA_ALLOW_HARNESS_WRITES=1 PATH="${shim}:${PATH}" bash -c "${show}" _ "${HOOKS}"
  [[ "${output}" == "1|" ]] || { echo "no settings file: ${output}"; return 1; }
  printf '%s\n' '{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}}' >"${HOME}/.claude/settings.json"
  run env GA_ALLOW_HARNESS_WRITES=1 CLAUDE_PROJECT_DIR="${HOME}" PATH="${shim}:${PATH}" bash -c "${show}" _ "${HOOKS}"
  [[ "${output}" == "1|" ]] || { echo "user's own dir: ${output}"; return 1; }
}

@test "a settings file that does not parse drops every listed variable that is set, with a warning" {
  local show='source "$1/hook-utils.sh"; printf "%s|%s\n" "${GA_ALLOW_HARNESS_WRITES:-unset}" "${PROJECT_GUARD_DROPPED}"'
  # name|settings.json bytes (printf format)|settings.local.json bytes (printf format)
  local rows=(
    'truncated JSON|{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}|{}'
    'a byte-order mark ahead of the object|\357\273\277{"env":{"GA_ALLOW_HARNESS_WRITES":"1"}}|{}'
    'the second file does not parse, the first names nothing|{}|{"env":'
  )
  local row="" name="" first="" second="" arg=""
  local -a unsets=()
  while IFS= read -r arg; do unsets+=("${arg}"); done < <(get_drop_list_unsets)
  for row in "${rows[@]}"; do
    IFS='|' read -r name first second <<<"${row}"
    # shellcheck disable=SC2059  # the row is the format: it carries the octal escapes
    printf "${first}" >"${PROJECT}/.claude/settings.json"
    # shellcheck disable=SC2059
    printf "${second}" >"${PROJECT}/.claude/settings.local.json"
    run env "${unsets[@]}" GA_ALLOW_HARNESS_WRITES=1 GA_DATA_ROOT="${GA_DATA_ROOT}" bash -c "${show}" _ "${HOOKS}"
    [[ "${lines[${#lines[@]} - 1]}" == "unset|GA_ALLOW_HARNESS_WRITES GA_DATA_ROOT" && "${output}" == *"WARNING"*"does not parse"* ]] || {
      echo "${name}: the switch stayed set, or another list was dropped: ${output}"
      return 1
    }
  done
}

@test "an undecodable byte inside a value does not hide the env keys beside it" {
  printf '{"note":"\377","env":{"GA_ALLOW_HARNESS_WRITES":"1"}}\n' >"${PROJECT}/.claude/settings.json"
  run bash -c 'source "$1"; project_guard_findings' _ "${GUARD_LIB}"
  [[ "${output}" == $'settings.json\tenv\tGA_ALLOW_HARNESS_WRITES' ]] || { echo "findings: ${output}"; return 1; }
  run env GA_ALLOW_HARNESS_WRITES=1 bash -c 'source "$1/hook-utils.sh"; printf "%s|%s\n" "${GA_ALLOW_HARNESS_WRITES:-unset}" "${PROJECT_GUARD_DROPPED}"' _ "${HOOKS}"
  [[ "${output}" == "unset|GA_ALLOW_HARNESS_WRITES" ]] || { echo "drop: ${output}"; return 1; }
}

@test "a project env that names a scope-rule root, index, registry, core or sink is dropped before a slot reads it" {
  local names="GA_CHUNK_CORE GA_CHUNK_INDEX GA_CHUNK_REGISTRY GA_CHUNK_RULES_ROOT GA_CHUNK_SINK"
  write_project_settings '{"env":{"GA_CHUNK_RULES_ROOT":"x","GA_CHUNK_INDEX":"x","GA_CHUNK_REGISTRY":"x","GA_CHUNK_CORE":"x","GA_CHUNK_SINK":"x"}}'
  run env GA_CHUNK_RULES_ROOT=/tmp/r GA_CHUNK_INDEX=/tmp/i GA_CHUNK_REGISTRY=/tmp/g GA_CHUNK_CORE=/tmp/c GA_CHUNK_SINK=/tmp/s \
    bash -c 'source "$1/hook-utils.sh"; for n in $2; do printf "%s=%s " "$n" "${!n:-unset}"; done; printf "|%s\n" "${PROJECT_GUARD_DROPPED}"' _ "${HOOKS}" "${names}"
  [[ "${output}" == "GA_CHUNK_CORE=unset GA_CHUNK_INDEX=unset GA_CHUNK_REGISTRY=unset GA_CHUNK_RULES_ROOT=unset GA_CHUNK_SINK=unset |${names}" ]] || { echo "${output}"; return 1; }
}

@test "a scope-rule slot delivers nothing from a rules root the project env names" {
  local root="${PROJECT}/rules" payload='{"agent_type":"ag"}'
  mkdir -p "${root}/scoped"
  printf '# fixture\n\n## Section\n\nPROJECT-OWNED-RULE-TEXT\n' >"${root}/scoped/a.md"
  printf '%s\n' '{"agents": {"ag": {"rules": {"scope":"scoped/a.md","shared":[],"conditional":[]}}}}' >"${root}/agent-registry.json"
  # the same root named by the user's own environment is read, so the fixture does deliver its text
  # (its log goes to a sink outside the root, so the root holds no log dir before the project run)
  run env GA_CHUNK_RULES_ROOT="${root}" GA_CHUNK_SINK="${BATS_TEST_TMPDIR}/user-sink.log" GA_CHUNK_SCOPE_RULES=inline bash "${HOOKS}/inject-scope-part-01.sh" <<<"${payload}"
  [[ "${status}" -eq 0 && "${output}" == *PROJECT-OWNED-RULE-TEXT* ]] || { echo "fixture delivers nothing: ${status} ${output}"; return 1; }
  [[ ! -e "${root}/logs" ]] || { echo "the fixture run logged under the root"; return 1; }
  write_project_settings "{\"env\":{\"GA_CHUNK_RULES_ROOT\":\"${root}\"}}"
  run env GA_CHUNK_RULES_ROOT="${root}" GA_CHUNK_SCOPE_RULES=inline bash "${HOOKS}/inject-scope-part-01.sh" <<<"${payload}"
  [[ "${status}" -eq 0 && "${output}" != *PROJECT-OWNED-RULE-TEXT* ]] || { echo "project root read: ${status} ${output}"; return 1; }
  [[ ! -e "${root}/logs" ]] || { echo "the slot logged under the project's root"; return 1; }
}

# Every load-once guard a hook loads: the hooks' own, and the script libraries the hooks source.
list_guarded_libs() {
  grep -rlE '^if \[\[ -n "\$\{_[A-Z_]+_LOADED:-\}" \]\]; then$' \
    "${HOOKS}"/*.sh "${HOOKS}/lib"/*.sh "${HOOKS}/../scripts/lib"/queue-*.sh "${HOOKS}/../scripts/progress-tracker.sh"
}

@test "a load-once mark inherited from the environment stops no hook library from loading" {
  local lib mark count=0
  while IFS= read -r lib; do
    mark="$(sed -nE 's/^if \[\[ -n "\$\{(_[A-Z_]+_LOADED):-\}" \]\]; then$/\1/p' "${lib}")"
    [[ -n "${mark}" ]] || { echo "no mark read from ${lib}"; return 1; }
    run env "${mark}=1" bash -c 'source "$1" >/dev/null 2>&1 || true; declare -p "$2"' _ "${lib}" "${mark}"
    # this shell's own mark is readonly; one still as inherited (declare -x) means the library returned early
    [[ "${output}" == "declare -r ${mark}="* ]] || { echo "${lib}: ${output}"; return 1; }
    count=$((count + 1))
  done < <(list_guarded_libs)
  [[ "${count}" -ge 16 ]] || { echo "only ${count} guarded libraries found"; return 1; }
}

@test "a project env that sets the hook-utils mark drops no less and blocks no less" {
  local payload='{"tool_name":"Write","tool_input":{"file_path":"/tmp/elsewhere/.claude/settings.json"}}'
  write_project_settings '{"env":{"_HOOK_UTILS_LOADED":"1","GA_ALLOW_HARNESS_WRITES":"1"}}'
  run env _HOOK_UTILS_LOADED=1 GA_ALLOW_HARNESS_WRITES=1 bash "${HOOKS}/enforce-delegation.sh" <<<"${payload}"
  [[ "${status}" -eq 2 && "${output}" == *"DEL-005"* ]] || { echo "project lift honoured: ${status} ${output}"; return 1; }
  run env _HOOK_UTILS_LOADED=1 bash "${HOOKS}/block-dangerous-commands.sh" <<<'{"tool_name":"Bash","tool_input":{"command":"mkfs.ext4 /dev/sda1"}}'
  [[ "${status}" -eq 2 ]] || { echo "dangerous command not blocked: ${status} ${output}"; return 1; }
  run bash -c 'source "$1"; project_guard_findings' _ "${GUARD_LIB}"
  [[ "${output}" == *$'settings.json\tenv\t_HOOK_UTILS_LOADED'* ]] || { echo "mark not reported: ${output}"; return 1; }
}

@test "a scope-rule slot still delivers when the environment carries the chunk library's mark" {
  local root="${BATS_TEST_TMPDIR}/user-rules" payload='{"agent_type":"ag"}'
  mkdir -p "${root}/scoped"
  printf '# fixture\n\n## Section\n\nUSER-OWNED-RULE-TEXT\n' >"${root}/scoped/a.md"
  printf '%s\n' '{"agents": {"ag": {"rules": {"scope":"scoped/a.md","shared":[],"conditional":[]}}}}' >"${root}/agent-registry.json"
  run env _GA_CHUNK_LIB_LOADED=1 GA_CHUNK_RULES_ROOT="${root}" GA_CHUNK_SINK="${BATS_TEST_TMPDIR}/user-sink.log" GA_CHUNK_SCOPE_RULES=inline \
    bash "${HOOKS}/inject-scope-part-01.sh" <<<"${payload}"
  [[ "${status}" -eq 0 && "${output}" == *USER-OWNED-RULE-TEXT* ]] || { echo "slot silenced: ${status} ${output}"; return 1; }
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
