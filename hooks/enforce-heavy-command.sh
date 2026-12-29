#!/usr/bin/env bash
# enforce-heavy-command.sh — PreToolUse(Bash) gate: a heavy command started outside a heavy slot of scripts/ga-wait.sh
# is refused on a full machine and pointed to that helper on any other. Full is what enforce-machine-load.sh calls
# full: strained or over-limit, from readings taken for this call. A session, its agents and those of a workflow are
# judged alike.
#
# Which commands are heavy: heavy_commands of [load_limit] in config.toml, without it the list of config.toml.example.
# How the command is read, and what that reading does not see: lib/heavy_command.py.
# Never refused: a call this hook could not judge — no reading, a failed one, a list or a judge that cannot be read, a
# fault of its own — and any call on an install without the helper.
#
# Off switch: GA_MACHINE_GATE_OFF, as for enforce-machine-load.sh.
# Exit codes: 0 = the call goes on, a heavy one with the helper's line as additionalContext · 2 = refused, with the
# reason and the way out as plain text on stderr.
# shellcheck disable=SC2310,SC2312  # a command that fails here is a call that could not be judged: it goes on

set -Eeuo pipefail
IFS=$'\n\t'

# Every end but the refusal is exit 0. On EXIT: bash 3.2 ends the shell with 2, which would block the call, on a
# library that does not parse, past any `||` and the ERR trap.
trap 'exit 0' EXIT
trap 'printf "[enforce-heavy-command] internal error at line %d: %s — fail-open (exit 0)\n" "${LINENO}" "${BASH_COMMAND}" >&2' ERR

# shellcheck source-path=SCRIPTDIR source=hook-utils.sh
source "${BASH_SOURCE%/*}/hook-utils.sh"
[[ -z "${GA_MACHINE_GATE_OFF:-}" ]] || exit 0
# shellcheck source-path=SCRIPTDIR source=lib/bounded-wait.sh
source "${BASH_SOURCE%/*}/lib/bounded-wait.sh"
# shellcheck source-path=SCRIPTDIR source=lib/machine-state.sh
source "${BASH_SOURCE%/*}/lib/machine-state.sh"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/atrium-config.sh
source "${_HOOK_UTILS_SCRIPTS_LIB}/atrium-config.sh"

# TUNE: seconds the judge may take; a longer run counts as no verdict
readonly JUDGE_SECS=10

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n input command
input="$(hook_read_input)"
command="$(hook_get_tool_input "${input}" command)"
[[ -n "${command}" ]] || exit 0

root="$(cd -- "${_HOOK_UTILS_SCRIPTS_LIB}/../.." && pwd)"
[[ -x "${root}/scripts/ga-wait.sh" ]] || exit 0

heavy="$(atrium_toml_get '[load_limit]' heavy_commands)"
# quotes left in the value are TOML's, no part of an entry; an array is no list the judge can read
heavy="${heavy//[\"\']/}"
[[ -n "${heavy}" && "${heavy}" != \[* ]] \
  || heavy="$(ATRIUM_CONFIG_TOML="${root}/config.toml.example" atrium_toml_get '[load_limit]' heavy_commands)"
# 2>/dev/null: a traceback could carry a part of the command
run_with_deadline "${JUDGE_SECS}" python3 -I -S "${BASH_SOURCE%/*}/lib/heavy_command.py" "${heavy}" \
  <<<"${command}" 2>/dev/null || exit 0

printf -v wait_call '%q run heavy -- <command>' "${root}/scripts/ga-wait.sh"
# `trap - ERR` inside the $( ): a reading that fails is an answer there, not a fault to report. The processor share
# stands as absent: not asked for, so not failed.
IFS=' ' read -r state reason <<<"$(
  trap - ERR
  machine_get_state "$(machine_get_settings)" <<<"cpu=absent $(machine_get_signs)"
)"
if [[ "${state}" == strained || "${state}" == over-limit ]]; then
  # The subshell owns no child, so no SIGCHLD cuts its write short (bash 3.2), and the exit status never rests on it.
  (printf 'This machine is full: %s. The command was not started. Use %s; it starts when there is room.\n' \
    "${reason}" "${wait_call}") >&2 || true
  trap - EXIT
  exit 2
fi
hook_add_advisory "Heavy commands wait for a place: ${wait_call}."
hook_flush_advisory PreToolUse
