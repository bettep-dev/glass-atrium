#!/usr/bin/env bash
# enforce-machine-load.sh — PreToolUse(Agent|Workflow) gate: a full machine takes no new builder and no workflow
# submission. Full is the state strained or over-limit (hooks/lib/machine-state.sh → machine_get_state), from
# readings taken for this call; every other state passes without a word.
#
# Never refused: an agent that only reads, and a call this hook could not judge — no reading, a failed one, an
# unreadable agent registry, a fault of its own. An agent start inside a running workflow never reaches this
# hook: that call has no PreToolUse event.
# Not judged here: the processor share, which never makes a machine full, and the growth of swap, which needs an
# earlier count.
#
# Off switch: GA_MACHINE_GATE_OFF, set to anything in the environment Claude Code is started with. A project's
# settings env cannot set it: hook-utils.sh drops every name such a file sets.
# Exit codes: 0 = the call goes on · 2 = refused, with the reason and the way out as plain text on stderr.
# shellcheck disable=SC2310,SC2312  # a command that fails here is a call that could not be judged: it goes on

set -Eeuo pipefail
IFS=$'\n\t'

# Every end but the refusal is exit 0. On EXIT: bash 3.2 ends the shell with 2, which would block the call, on a
# library that does not parse, past any `||` and the ERR trap.
trap 'exit 0' EXIT
trap 'printf "[enforce-machine-load] internal error at line %d: %s — fail-open (exit 0)\n" "${LINENO}" "${BASH_COMMAND}" >&2' ERR

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"
[[ -z "${GA_MACHINE_GATE_OFF:-}" ]] || exit 0
# shellcheck source-path=SCRIPTDIR source=lib/machine-state.sh
source "${BASH_SOURCE%/*}/lib/machine-state.sh"

# The state word and its reason, read now. The processor share stands as absent: not asked for, so not failed.
get_state() {
  local signs settings
  signs="$(machine_get_signs)"
  settings="$(machine_get_settings)"
  machine_get_state "${settings}" <<<"cpu=absent ${signs}"
}

# Ends the call. The subshell owns no child, so no SIGCHLD cuts its write short (bash 3.2), and the exit status
# never rests on that write. Args: $1=reason, $2=what was not done and the way out
refuse_call() {
  (printf 'This machine is full: %s. %s\n' "$1" "$2") >&2 || true
  trap - EXIT
  exit 2
}

input="$(hook_read_input)"
tool="$(hook_get_field "${input}" tool_name)"
[[ "${tool}" == Agent || "${tool}" == Workflow ]] || exit 0

# `trap - ERR` inside the $( ): a reading that fails is an answer there, not a fault to report
IFS=' ' read -r state reason <<<"$(trap - ERR && get_state)"
[[ "${state}" == strained || "${state}" == over-limit ]] || exit 0

if [[ "${tool}" == Workflow ]]; then
  refuse_call "${reason}" "The workflow was not submitted. Make the same call again in two minutes."
fi
machine_is_builder "$(hook_get_tool_input "${input}" subagent_type)" || exit 0
refuse_call "${reason}" "The agent was not started. Make the same call again in two minutes. Agents that only read can start now."
