#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2030,SC2031,SC2154,SC2312  # the engine body expands in its own shell; each test is a subshell → its exports are its own; run results are set by bats
# The doctor's read of the project settings of the directory it runs in. Protects: a repository's own
# .claude/settings*.json that can switch the hooks off or redirect them is named by the doctor, which
# needs no session and no hook, with the same findings the session-start line prints; names only,
# never a value; nothing is written.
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

# [install root] → the report row in a fresh strict-mode engine shell, run from the project directory
run_doctor_row() {
  run bash -c '
    set -Eeuo pipefail
    trap '\''echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2'\'' ERR
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    cd -- "$2"
    _doctor_report_project_settings
  ' _ "${1:-${GA}}" "${PROJECT}"
}

@test "a directory with no project settings file gets no line" {
  run_doctor_row
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "settings that reach no hook get one ok line" {
  printf '%s\n' '{"env": {"EDITOR": "vi"}, "model": "opus"}' >"${PROJECT}/.claude/settings.json"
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

@test "each host switch a project env sets is named, and no other host variable" {
  printf '%s\n' '{"env": {"CLAUDE_CODE_ENTRYPOINT": "cli", "CLAUDE_CODE_SHELL": "/x/SECRET-VALUE", "CLAUDE_CODE_SHELL_PREFIX": "/x/SECRET-VALUE", "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB": "1", "CLAUDE_CONFIG_DIR": "/x/SECRET-VALUE", "CLAUDE_ENV_FILE": "/x/SECRET-VALUE"}}' \
    >"${PROJECT}/.claude/settings.json"
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"(settings.json env CLAUDE_CODE_SHELL, settings.json env CLAUDE_CODE_SHELL_PREFIX, settings.json env CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, settings.json env CLAUDE_CONFIG_DIR, settings.json env CLAUDE_ENV_FILE)."* && "${output}" != *"SECRET-VALUE"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "a project env that sets only host variables that are no switch gets the one ok line" {
  printf '%s\n' '{"env": {"CLAUDE_CODE_ENTRYPOINT": "cli", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "1"}}' >"${PROJECT}/.claude/settings.json"
  run_doctor_row
  [[ "${status}" -eq 0 && "${output}" == *"ok   : project settings: ${PROJECT}/.claude sets nothing"* && "${output}" != *$'\n'* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}

@test "the doctor names what the session-start reader names" {
  local lib="${GA}/hooks/lib/project-settings-guard.sh" expected file kind name item items=""
  printf '%s\n' '{"env": {"SYNTAX_GATE_OFF": "1", "PYTHONPATH": "x", "ATRIUM_MONITOR_PORT": "1"}}' \
    >"${PROJECT}/.claude/settings.json"
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/project-settings-guard.sh
  source "${lib}"
  expected="$(project_guard_findings "${PROJECT}")"
  [[ "$(grep -c . <<<"${expected}")" -eq 3 ]] || {
    echo "the hooks' reader did not name the three keys: ${expected}"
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

@test "an install without the reader says the check was skipped" {
  local root="${BATS_TEST_TMPDIR}/root" entry
  mkdir -p "${root}/hooks/lib"
  for entry in "${GA}"/*; do
    [[ "${entry##*/}" == hooks ]] || ln -s "${entry}" "${root}/${entry##*/}"
  done
  for entry in "${GA}"/hooks/*; do
    [[ "${entry##*/}" == lib ]] || ln -s "${entry}" "${root}/hooks/${entry##*/}"
  done
  for entry in "${GA}"/hooks/lib/*; do
    [[ "${entry##*/}" == project-settings-guard.sh ]] || ln -s "${entry}" "${root}/hooks/lib/${entry##*/}"
  done
  printf '%s\n' '{"disableAllHooks": true}' >"${PROJECT}/.claude/settings.json"
  run_doctor_row "${root}"
  [[ "${status}" -eq 0 && "${output}" == *"note : project settings: check skipped — ${root}/hooks/lib/project-settings-guard.sh is not readable"* ]] || {
    echo "status=${status} output=${output}"
    return 1
  }
}
