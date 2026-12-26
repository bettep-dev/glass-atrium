#!/usr/bin/env bats
# waiting-line.bats — the waiting line behind named locks: its folder (hooks/lib/line-store.sh), the check of a
# holder's process (hooks/lib/line-process.sh) and the command that takes a lock (scripts/ga-wait.sh).
#
# Hermetic: HOME and the data root of every test lie under its own temp folder. The one test that asks for the
# account's real home reads the path only; it creates nothing.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
STORE_LIB="${GA}/hooks/lib/line-store.sh"

setup() {
  unset CLAUDE_PROJECT_DIR
  # physical: ps and the settings lookup see resolved paths
  BASE="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  export HOME="${BASE}/home" GA_DATA_ROOT="${BASE}/root"
  PROJECT="${BASE}/repo"
  LINE="${GA_DATA_ROOT}/data/ga-waiting-line"
  mkdir -p "${HOME}/.claude" "${PROJECT}/.claude" "${PROJECT}/a/b"
}

# The folder path as a script with working directory $1 reads it.
print_line_dir() {
  (cd -- "$1" && bash -c 'set -Eeuo pipefail; source "$1"; line_get_dir' _ "${STORE_LIB}")
}

write_settings() { printf '%s\n' "$2" >"$1/.claude/settings.json"; }

@test "the line's folder follows the user's data root, else the home folder" {
  [ "$(print_line_dir "${PROJECT}")" = "${LINE}" ] || return 1
  unset GA_DATA_ROOT
  [ "$(print_line_dir "${PROJECT}")" = "${HOME}/.glass-atrium/data/ga-waiting-line" ]
}

@test "a data root that is no absolute path gives no folder" {
  export GA_DATA_ROOT=relative/root
  run print_line_dir "${PROJECT}"
  [ "${status}" -ne 0 ] && [ -z "${output}" ]
}

@test "a data root the project's settings name picks no folder, from the project, a subfolder or a hook" {
  local want="${HOME}/.glass-atrium/data/ga-waiting-line" where
  write_settings "${PROJECT}" '{"env":{"GA_DATA_ROOT":"/tmp/elsewhere"}}'
  for where in "${PROJECT}" "${PROJECT}/a/b"; do
    [ "$(print_line_dir "${where}")" = "${want}" ] || { echo "from ${where}"; return 1; }
  done
  # a nearer settings file that sets nothing hides no outer one
  mkdir -p "${PROJECT}/a/.claude"
  write_settings "${PROJECT}/a" '{"permissions":{}}'
  [ "$(print_line_dir "${PROJECT}/a/b")" = "${want}" ] || { echo "a nearer file hid the outer one"; return 1; }
  # a hook is told the project and may run anywhere
  export CLAUDE_PROJECT_DIR="${PROJECT}"
  [ "$(print_line_dir "${HOME}")" = "${want}" ] || { echo "from a hook"; return 1; }
  # a project folder the environment points elsewhere does not hide the folder the script stands in
  export CLAUDE_PROJECT_DIR="${HOME}"
  [ "$(print_line_dir "${PROJECT}/a/b")" = "${want}" ]
}

@test "a home folder the project's settings name picks no folder" {
  local account
  account="$(unset HOME && printf '%s' ~)"
  unset GA_DATA_ROOT
  write_settings "${PROJECT}" '{"env":{"HOME":"/tmp/elsewhere"}}'
  [ "$(print_line_dir "${PROJECT}/a/b")" = "${account}/.glass-atrium/data/ga-waiting-line" ]
}

@test "reading the folder's path leaves the caller's environment as it is" {
  write_settings "${PROJECT}" '{"env":{"GA_DATA_ROOT":"/tmp/elsewhere","NODE_ENV":"test"}}'
  export NODE_ENV=user
  run bash -c 'cd "$2" && source "$1" && line_get_dir >/dev/null && printf "%s|%s" "${GA_DATA_ROOT}" "${NODE_ENV}"' \
    _ "${STORE_LIB}" "${PROJECT}"
  [ "${output}" = "${GA_DATA_ROOT}|user" ]
}

open_line() { bash -c 'set -Eeuo pipefail; source "$1"; line_open' _ "${STORE_LIB}"; }

@test "the folder and what is in it are made for the user only, whatever the umask, and an open one is closed" {
  load '../../test/lib/stat-mode'
  local dir
  (umask 000 && open_line) || return 1
  for dir in "${LINE}" "${LINE}/entries" "${LINE}/leases"; do
    [ "$(mode_of "${dir}")" = "700" ] || { echo "${dir}: $(mode_of "${dir}")"; return 1; }
  done
  chmod 755 "${LINE}/leases"
  open_line || return 1
  [ "$(mode_of "${LINE}/leases")" = "700" ]
}

@test "a symbolic link in the place of the folder or of a part of it is refused, and nothing is made behind it" {
  local part
  mkdir -p "${BASE}/target"
  for part in "" /entries /leases; do
    export GA_DATA_ROOT="${BASE}/root${part//\//-}"
    LINE="${GA_DATA_ROOT}/data/ga-waiting-line"
    if [ -n "${part}" ]; then mkdir -p "${LINE}"; else mkdir -p "${LINE%/*}"; fi
    ln -s "${BASE}/target" "${LINE}${part}"
    run open_line
    [ "${status}" -ne 0 ] || { echo "accepted: ${part:-the folder itself}"; return 1; }
    [ -z "$(ls -A "${BASE}/target")" ] || { echo "made behind the link: ${part:-the folder itself}"; return 1; }
    unlink "${LINE}${part}"
    open_line || { echo "refused without the link: ${part:-the folder itself}"; return 1; }
  done
}
