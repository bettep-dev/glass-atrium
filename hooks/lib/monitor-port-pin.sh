#!/usr/bin/env bash
# monitor-port-pin.sh — the monitor's port as install and update record it (scripts/render-monitor-env.sh), for a caller
# that takes none from the environment, monitor/.env or config.toml, which an agent session can change. No default port:
# a record that cannot be vouched for gives nothing, and the caller decides what that means.
# Declaration-only, sourced by hook-utils.sh, queue-permission-prompt.sh and lib/ga-doctor.sh. Bash 3.2+ (macOS stock).

# <hooks folder> → the root of the install that folder stands in, links resolved → no variable and no linked folder names
# another place
hook_get_install_root() {
  (CDPATH='' cd -P -- "$1/.." && pwd -P)
}

# <path> → 0 for a regular file, not a link, that this user owns and that group and others cannot write: the only shape a
# trust file is read in
hook_owner_only_file() {
  local mode=""
  [[ -f "${1}" && ! -L "${1}" && -O "${1}" ]] || return 1
  mode="$(stat -c '%a' -- "${1}" 2>/dev/null || stat -f '%Lp' -- "${1}" 2>/dev/null || true)"
  [[ "${mode}" =~ ^[0-7]*[0145][0145]$ ]]
}

# <pin> → the port on its first line; status 1 and nothing for a file of another shape, or a line that is no port
hook_get_pinned_port() {
  local port=""
  # shellcheck disable=SC2310  # predicate: status 1 is the no-port answer
  hook_owner_only_file "$1" || return 1
  IFS= read -r port <"$1" || true
  [[ "${port}" =~ ^[0-9]{1,5}$ ]] && ((10#${port} >= 1 && 10#${port} <= 65535)) || return 1
  printf '%s\n' "$((10#${port}))"
}
