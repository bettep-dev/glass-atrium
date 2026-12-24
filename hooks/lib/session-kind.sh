#!/usr/bin/env bash
# session-kind.sh — which kind of main session a hook's Claude process (CLAUDE_PID) runs, decided once: the queue
# listener serves an interactive one (queue-listener.sh → is_listenable_session), and the turn-end check asks a
# background job one, which no listener serves, for its own wait (queue-turn-end-check.sh → set_wait_reason).
# Declaration-only. The sourcing hook loads lib/session-entrypoint.sh and scripts/lib/queue-session.sh first.
# Bash 3.2+ (macOS stock).

# a background job's session process runs under this host process (`claude --bg`); interactive ones under a terminal
readonly BG_PTY_HOST_FLAG=--bg-pty-host
readonly SESSION_KIND_INTERACTIVE=interactive
readonly SESSION_KIND_BACKGROUND=background

# → the kind of this Claude process's session, one word, always status 0:
#   interactive — cli entrypoint, no print flag in its arguments, no job dir, and a parent that is no background-job host
#   background — cli entrypoint, no print flag in its arguments, and a job dir or a background-job host as its parent
# Nothing for a headless run (another entrypoint, a print flag) and for a session it cannot decide: no pid, or
# arguments or a parent it cannot read. With a job dir the parent is never read.
get_session_kind() {
  local pid parent_pid parent
  # shellcheck disable=SC2310  # a single [[ ]] test
  is_owner_facing_session || return 0
  pid="$(queue_get_pid)"
  [[ -n "${pid}" ]] || return 0
  # shellcheck disable=SC2310  # a single ps read → unreadable arguments count as a print-mode run
  if is_print_mode_process "${pid}"; then return 0; fi
  if [[ -n "${CLAUDE_JOB_DIR:-}" ]]; then
    printf '%s\n' "${SESSION_KIND_BACKGROUND}"
    return 0
  fi
  parent_pid="$(ps -o ppid= -p "${pid}" 2>/dev/null)" || return 0
  parent_pid="${parent_pid//[[:space:]]/}"
  [[ "${parent_pid}" =~ ${QUEUE_PID_SHAPE} ]] || return 0
  parent="$(ps -o command= -p "${parent_pid}" 2>/dev/null)" || return 0
  [[ -n "${parent}" ]] || return 0
  if [[ "${parent}" == *"${BG_PTY_HOST_FLAG}"* ]]; then
    printf '%s\n' "${SESSION_KIND_BACKGROUND}"
  else
    printf '%s\n' "${SESSION_KIND_INTERACTIVE}"
  fi
}

# <pid> → 0 when that process's argv carries a print flag, or when its argv cannot be read (fails closed); a second
# headless signal beside the entrypoint, which a `claude -p` child of an interactive session inherits as `cli`
is_print_mode_process() {
  local command word words
  command="$(ps -ww -o command= -p "$1" 2>/dev/null)" || return 0
  [[ -n "${command}" ]] || return 0
  IFS=' ' read -r -a words <<<"${command}"
  for word in "${words[@]}"; do
    case "${word}" in
      -p | --print | --print=*) return 0 ;;
      *) ;;
    esac
  done
  return 1
}
