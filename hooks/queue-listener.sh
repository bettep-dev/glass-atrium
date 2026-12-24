#!/usr/bin/env bash
# queue-listener.sh — SessionStart and Stop hook, bound asyncRewake: in an interactive main session it execs the queue
# CLI's listen step, which polls this session's answered owner-queue count without claiming and wakes the idle session
# with one count line naming the pending command (exit 2) — never an item's text.
# Exits 0 at once for a subagent payload, a non-cli entrypoint or a print flag in its process's arguments (`claude -p`
# runs an asyncRewake hook synchronously and would hold its run for the listener's lifetime), a background job, or a
# session whose kind it cannot decide.
# Disposition reask, as a wake into its own turn, never a block of the turn end that started it. Fail-open: exit 0.

set -Eeuo pipefail
IFS=$'\n\t'
# inside a $( ) the trap fails the substitution, so its caller still sees the failure
trap 'if ((BASH_SUBSHELL > 0)); then exit 1; fi; exit 0' ERR

# bash 3.2 ends the shell with 2 on a library that does not parse, past any `||` and the ERR trap → made 0 here
trap 'exit 0' EXIT

# No variable from a project's settings env reaches this hook: dropped before anything is read.
# shellcheck source-path=SCRIPTDIR source=lib/project-env-drop.sh
[[ ! -r "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh" ]] || source "${BASH_SOURCE[0]%/*}/lib/project-env-drop.sh"

self="${BASH_SOURCE[0]}"
if [[ -L "${self}" ]]; then
  self="$(readlink -f -- "${self}")" || exit 0
fi
lib="${self%/*}/../scripts/lib/queue-session.sh"
cli="${self%/*}/../scripts/atrium-queue.sh"
[[ -f "${lib}" && -x "${cli}" ]] || exit 0
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/queue-session.sh
source "${lib}" 2>/dev/null || exit 0
# shellcheck source=lib/session-entrypoint.sh
source "${self%/*}/lib/session-entrypoint.sh" 2>/dev/null || exit 0
# shellcheck source-path=SCRIPTDIR source=lib/session-kind.sh
source "${self%/*}/lib/session-kind.sh" 2>/dev/null || exit 0

main() {
  local payload="" fields session_id
  if [[ ! -t 0 ]]; then payload="$(head -c 65536 2>/dev/null)" || payload=""; fi
  # shellcheck disable=SC2310  # each gate is a plain test → exit 0
  is_listenable_session || exit 0
  # a main-session payload → "main <its session_id>"; nothing for a subagent's or a malformed one
  fields="$(jq -r 'if type == "object" and (has("agent_id") | not) then "main \(.session_id | strings // "")"
    else empty end' <<<"${payload}" 2>/dev/null)" || exit 0
  [[ "${fields}" == "main "* ]] || exit 0
  session_id="$(queue_get_session_id "${fields#main }")"
  [[ -n "${session_id}" ]] || exit 0
  export CLAUDE_CODE_SESSION_ID="${session_id}"
  exec "${cli}" listen </dev/null
}

# 0 for an interactive main session's process: cli entrypoint, no job dir, no print flag in its arguments, and a parent
# that is no background-job host — arguments or a parent it cannot read fail closed (lib/session-kind.sh decides)
is_listenable_session() {
  [[ "$(get_session_kind)" == "${SESSION_KIND_INTERACTIVE}" ]]
}

main
exit 0
