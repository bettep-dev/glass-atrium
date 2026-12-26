#!/usr/bin/env bash
# line-store.sh — the folder of the waiting line and where it is. Sourced by scripts/ga-wait.sh; the caller owns
# strict mode. Agents cannot write the folder: hooks/enforce-delegation.sh and hooks/block-owner-impersonation.sh
# refuse every file-tool write and shell command that names its last part, LINE_DIR_NAME, wherever it lies.

readonly LINE_DIR_NAME="ga-waiting-line"
readonly _LINE_LIB_DIR="${BASH_SOURCE[0]%/*}"

# shellcheck source-path=SCRIPTDIR source=project-settings-guard.sh
source "${_LINE_LIB_DIR}/project-settings-guard.sh"

LINE_DIR=""

# Prints the folder's path; status 1 = no absolute root to put it under. Every variable a project's settings set is
# dropped before the root is read, HOME included (the account's own home then counts), so a repository cannot give its
# scripts a line of their own. The body is a subshell: the caller, and the command it starts, keep their environment.
line_get_dir() (
  hook_drop_project_env_overrides ancestors
  # shellcheck disable=SC2310  # predicate call
  if project_guard_sets_home; then unset -v HOME; fi
  LINE_DIR=~
  LINE_DIR="${GA_DATA_ROOT:-${LINE_DIR%/}/.glass-atrium}"
  [[ "${LINE_DIR}" == /* ]] || exit 1
  printf '%s\n' "${LINE_DIR%/}/data/${LINE_DIR_NAME}"
)

# Sets LINE_DIR and makes what is missing of the folder; status 1 = it cannot be used.
line_open() {
  local dir
  LINE_DIR="$(line_get_dir)" || return 1
  [[ -d "${LINE_DIR%/*}" ]] || (umask 077 && mkdir -p -- "${LINE_DIR%/*}") 2>/dev/null || return 1
  for dir in "${LINE_DIR}" "${LINE_DIR}/entries" "${LINE_DIR}/leases"; do
    # before the next part is made: one below a linked folder would land in the link's target
    [[ ! -L "${dir}" ]] || return 1
    # a second caller may make it in between: what counts is what stands there afterwards
    [[ -e "${dir}" ]] || mkdir -m 700 -- "${dir}" 2>/dev/null || true
  done
  line_is_usable && chmod -- 700 "${LINE_DIR}" "${LINE_DIR}/entries" "${LINE_DIR}/leases" 2>/dev/null
}

# True while the folder and its parts are the user's own directories, no links, that can be read and written.
line_is_usable() {
  local dir
  for dir in "${LINE_DIR}" "${LINE_DIR}/entries" "${LINE_DIR}/leases"; do
    [[ -d "${dir}" && ! -L "${dir}" && -O "${dir}" && -r "${dir}" && -w "${dir}" && -x "${dir}" ]] || return 1
  done
}
