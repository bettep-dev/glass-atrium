#!/usr/bin/env bash
# monitor-page.sh — the ports the monitor's page answers on, for a hook that keeps an agent off it.
# Sourced after hook-utils.sh, which gives the recorded port and the folder of the configuration reader. Bash 3.2+.

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE[0]%/*}/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/atrium-config.sh disable=SC2154  # set by hook-utils.sh
source "${_HOOK_UTILS_SCRIPTS_LIB}/atrium-config.sh"

# Prints each port once, one per line: the recorded one (the shipped default without a record), the one the resolver
# gives, and the remote listener's from config.toml and from the rendered monitor/.env. No source takes the recorded
# one away.
# shellcheck disable=SC2310,SC2312  # a source that gives nothing is no failure
hook_get_page_ports() {
  local port
  {
    hook_approval_port
    hook_monitor_port 2>/dev/null || true
    atrium_toml_get '[remote_access]' port || true
    sed -n 's/^ATRIUM_REMOTE_PORT=\([0-9]*\)$/\1/p' "$(atrium_monitor_env_file)" 2>/dev/null || true
  } | while IFS= read -r port; do
    if [[ "${port}" =~ ^0*([1-9][0-9]{0,4})$ ]]; then printf '%s\n' "${BASH_REMATCH[1]}"; fi
  done | LC_ALL=C sort -u
}
