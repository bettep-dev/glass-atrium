#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2154,SC2312  # the engine body expands in its own shell; each test is a subshell → its exports are its own; run results are set by bats
# The doctor's read of the project settings of the directory it runs in. Protects: a repository's own
# .claude/settings*.json that can switch the hooks off or redirect them is named by the doctor, which
# needs no session and no hook, with the same findings the session-start line prints; names only,
# never a value; nothing is written. The same reader counts the hooks on the permission event that are
# not this install's own, in the project's settings and in the user's.
#
# Hermetic: HOME, the data root and the project are temp dirs.
#
# Run via: bats test/doctor-project-settings.bats
# Requires: bats >= 1.5.0, python3, bash 3.2+

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd -P)"

setup() {
  unset CLAUDE_CONFIG_DIR CLAUDE_PROJECT_DIR ROOT
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_TARGET_HOME="${HOME}/.claude"
  export GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data"
  PROJECT="${BATS_TEST_TMPDIR}/project"
  mkdir -p "${GA_TARGET_HOME}" "${GA_DATA_ROOT}" "${PROJECT}/.claude"
}

# [install root] [report function] → its rows in a fresh strict-mode engine shell, run from the project directory
run_doctor_row() {
  run bash -c '
    set -Eeuo pipefail
    trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    cd -- "$2"
    "$3"
  ' _ "${1:-${GA}}" "${PROJECT}" "${2:-_doctor_report_project_settings}"
}

# <file> <command> → a settings file whose one hook, on the permission event, runs the command
write_permission_hook() {
  mkdir -p "${1%/*}"
  jq -n --arg c "$2" '{hooks: {PermissionRequest: [{hooks: [{type: "command", command: $c}]}]}}' >"$1"
}

# <install root> <hook library> → an install linked to this one that lacks the library
link_install_without() {
  local root="$1" entry
  mkdir -p "${root}/hooks/lib"
  for entry in "${GA}"/*; do
    [[ "${entry##*/}" == hooks ]] || ln -s "${entry}" "${root}/${entry##*/}"
  done
  for entry in "${GA}"/hooks/*; do
    [[ "${entry##*/}" == lib ]] || ln -s "${entry}" "${root}/hooks/${entry##*/}"
  done
  for entry in "${GA}"/hooks/lib/*; do
    [[ "${entry##*/}" == "$2" ]] || ln -s "${entry}" "${root}/hooks/lib/${entry##*/}"
  done
}

@test "a directory with no project settings file gets no line" {
  run_doctor_row
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "settings that reach no hook get one ok line" {
  printf '%s\n' '{"env": {"EDITOR": "vi", "CLAUDE_CODE_ENTRYPOINT": "cli", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "1"}, "model": "opus"}' \
    >"${PROJECT}/.claude/settings.json"
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"ok   : project settings: ${PROJECT}/.claude sets nothing that switches the hooks off or redirects them" && "${output}" != *$'\n'* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "each kind of finding is named by file and key, never by value" {
  printf '%s\n' '{"disableAllHooks": true, "env": {"PATH": "/tmp/SECRET-VALUE/bin", "EDITOR": "vi"}}' \
    >"${PROJECT}/.claude/settings.json"
  printf '%s\n' '{"env": {"GA_DATA_ROOT": "/tmp/SECRET-VALUE/data", "BASH_ENV": "/tmp/SECRET-VALUE/rc"}}' \
    >"${PROJECT}/.claude/settings.local.json"
  run_doctor_row
  [[ "${status}" -eq 0 ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
  [[ "${output}" == *"note : project settings: ${PROJECT}/.claude can switch Glass Atrium's hooks off or redirect them (settings.json disableAllHooks, settings.json env PATH, settings.local.json env BASH_ENV, settings.local.json env GA_DATA_ROOT)."* ]] || {
    echo "the findings line is missing or differs: ${output}"
    return 1
  }
  [[ "${output}" == *"takes effect before any hook runs"* && "${output}" != *"SECRET-VALUE"* && "${output}" != *"EDITOR"* ]] || {
    echo "the line lacks the reason, or carries a value or a harmless key: ${output}"
    return 1
  }
}

@test "the doctor names what the session-start reader names" {
  local lib="${GA}/hooks/lib/project-settings-guard.sh" expected file kind name item items=""
  printf '%s\n' '{"env": {"SYNTAX_GATE_OFF": "1", "PYTHONPATH": "x", "ATRIUM_MONITOR_PORT": "1", "CLAUDE_CODE_SHELL": "x", "CLAUDE_CODE_SHELL_PREFIX": "x", "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "1", "CLAUDE_ENV_FILE": "x"}}' \
    >"${PROJECT}/.claude/settings.json"
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/project-settings-guard.sh
  source "${lib}"
  expected="$(project_guard_findings "${PROJECT}")"
  [[ "$(grep -c . <<<"${expected}")" -eq 7 ]] || {
    echo "the hooks' reader did not name the seven keys: ${expected}"
    return 1
  }
  while IFS=$'\t' read -r file kind name; do
    item="${file} ${kind} ${name}"
    items="${items:+${items}, }${item}"
  done <<<"${expected}"
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"(${items})."* ]] || {
    echo "status=${status} expected (${items}) in: ${output}"
    return 1
  }
}

@test "a settings file that does not parse is named as unreadable" {
  printf '%s\n' '{"env": ' >"${PROJECT}/.claude/settings.json"
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"(settings.json unreadable)."* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "the project directory a session names is read instead of the working directory" {
  local other="${BATS_TEST_TMPDIR}/other"
  mkdir -p "${other}/.claude"
  printf '%s\n' '{"disableAllHooks": true}' >"${other}/.claude/settings.json"
  CLAUDE_PROJECT_DIR="${other}" run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"project settings: ${other}/.claude can switch"*"(settings.json disableAllHooks)."* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "the user's own settings directory is never reported as a project's" {
  printf '%s\n' '{"disableAllHooks": true}' >"${HOME}/.claude/settings.json"
  PROJECT="${HOME}" run_doctor_row
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "settings that name HOME are reported when HOME points at them" {
  printf '%s\n' '{"env": {"GA_ROOT": "x", "HOME": "x"}}' >"${PROJECT}/.claude/settings.json"
  HOME="${PROJECT}" run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"(settings.json env GA_ROOT, settings.json env HOME)."* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "an install without the reader says the check was skipped" {
  local root="${BATS_TEST_TMPDIR}/root"
  link_install_without "${root}" project-settings-guard.sh
  printf '%s\n' '{"disableAllHooks": true}' >"${PROJECT}/.claude/settings.json"
  run_doctor_row "${root}"
  [[ "${status}" -eq 0 && "${output}" == *"note : project settings: check skipped — ${root}/hooks/lib/project-settings-guard.sh is not readable"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
  run_doctor_row "${root}" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "${output}" == *"note : permission hooks: check skipped — ${root}/hooks/lib/project-settings-guard.sh is not readable"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "an install without the profile grammar says the profiles were not read, and still reads the target's settings" {
  local root="${BATS_TEST_TMPDIR}/root" unread="note : permission hooks: the profiles' settings were not read"
  link_install_without "${root}" claude-config-dirs.sh
  mkdir -p "${HOME}/.claude-work"
  printf '{}\n' >"${HOME}/.claude-work/.claude.json"
  write_permission_hook "${HOME}/.claude-work/settings.json" '/tmp/answer.sh'
  run_doctor_row "${root}" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "${output}" == *"${unread}"* && "${output}" != *"ok   :"* && "${output}" != *"ERROR:"* ]] || {
    echo "a profile's hook only: status=${status} output=${output}"
    return 1
  }
  write_permission_hook "${GA_TARGET_HOME}/settings.json" '/tmp/answer.sh'
  run_doctor_row "${root}" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "${output}" == *"${unread}"* && "${output}" == *"${GA_TARGET_HOME}/settings.json binds 1 hook(s)"* ]] || {
    echo "the target's hook too: status=${status} output=${output}"
    return 1
  }
}

@test "a project's hook on the permission event gets its own line and is not called a switch-off" {
  write_permission_hook "${PROJECT}/.claude/settings.local.json" '/tmp/SECRET-VALUE/answer.sh'
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"ok   : project settings: ${PROJECT}/.claude sets nothing that switches the hooks off"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
  [[ "${output}" == *"note : permission hooks: ${PROJECT}/.claude/settings.local.json binds 1 hook(s) to PermissionRequest that are not Glass Atrium's"* && "${output}" != *"SECRET-VALUE"* ]] || {
    echo "the permission line is missing, or carries the command: ${output}"
    return 1
  }
}

@test "a foreign hook on the permission event is reported in each settings file of the user's, and none is changed" {
  local own="${HOME}/.glass-atrium/hooks/own.sh" file before
  local -a files=("${GA_TARGET_HOME}/settings.json" "${GA_TARGET_HOME}/settings.local.json" "${HOME}/.claude-work/settings.json")
  mkdir -p "${HOME}/.claude-work"
  printf '{}\n' >"${HOME}/.claude-work/.claude.json"
  for file in "${files[@]}"; do write_permission_hook "${file}" "${own}"; done
  run_doctor_row "" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "${output}" == *"ok   : permission hooks: "* && "${output}" != *"note :"* ]] || {
    echo "own hooks only: status=${status} output=${output}"
    return 1
  }
  for file in "${files[@]}"; do
    write_permission_hook "${file}" '/tmp/SECRET-VALUE/answer.sh'
    before="$(<"${file}")"
    run_doctor_row "" _doctor_report_permission_hooks
    [[ "${status}" -eq 0 && "${output}" == *"note : permission hooks: ${file} binds 1 hook(s) to PermissionRequest that are not Glass Atrium's"* && "${output}" != *"SECRET-VALUE"* && "${output}" != *"ok   :"* ]] || {
      echo "${file}: status=${status} output=${output}"
      return 1
    }
    [[ "$(grep -c 'note :' <<<"${output}")" -eq 1 && "$(<"${file}")" == "${before}" ]] || {
      echo "${file}: another file is named too, or the file changed: ${output}"
      return 1
    }
    write_permission_hook "${file}" "${own}"
  done
}

@test "a profile whose settings link to the target's is reported once" {
  write_permission_hook "${GA_TARGET_HOME}/settings.json" '/tmp/answer.sh'
  mkdir -p "${HOME}/.claude-work"
  printf '{}\n' >"${HOME}/.claude-work/.claude.json"
  ln -s "${GA_TARGET_HOME}/settings.json" "${HOME}/.claude-work/settings.json"
  run_doctor_row "" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "$(grep -c 'note :' <<<"${output}")" -eq 1 && "${output}" == *"${GA_TARGET_HOME}/settings.json binds 1 hook(s)"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "a user settings file that does not parse is named as unread, never passed as clean" {
  printf '%s\n' '{"hooks": ' >"${GA_TARGET_HOME}/settings.json"
  run_doctor_row "" _doctor_report_permission_hooks
  [[ "${status}" -eq 0 && "${output}" == *"note : permission hooks: ${GA_TARGET_HOME}/settings.json could not be read"* && "${output}" != *"ok   :"* && "${output}" != *"ERROR:"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}
