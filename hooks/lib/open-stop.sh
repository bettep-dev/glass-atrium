#!/usr/bin/env bash
# open-stop.sh — the open-stop mark: one small file per teammate that ended its turn with no completion
# block ever delivered in its transcript. Such a teammate stays idle until a message wakes it, and its
# SubagentStop removes its live-child marker, so nothing else names it afterwards.
#   written   track-outcome.sh, at the SubagentStop, from the verdict of its own transcript read
#   listed    advisory-subagent-budget.sh, once, on the owning main session's next tool call
#   removed   by that listing · by agent-tracker.sh when the agent starts again · by track-outcome.sh at
#             a later stop with a delivered block · by enforce-commit-guard.sh past LIVE_CHILD_TTL_MIN
# The file is named after the agent id and holds the teammate's name as one token. An id or a name comes
# from hook input: it is matched or rewritten here, and never evaluated.
# Declaration-only. The sourcing hook loads hook-utils.sh first (OPEN_STOP_DIR, LIVE_CHILD_DIR, ga_guard_path);
# without it every function here does nothing.
# Bash 3.2+ (macOS stock).

# The two verdict words track-outcome.sh's parser prints for a teammate stop (its open_stop field).
readonly OPEN_STOP_OPEN=open
readonly OPEN_STOP_DELIVERED=delivered
# shellcheck disable=SC2034  # read by advisory-subagent-budget.sh → list_open_stops
readonly OPEN_STOP_LIST_MAX=5
readonly OPEN_STOP_KEY_MAX=200
readonly OPEN_STOP_NAME_MAX=64
# Spelled out, never a range: a range follows the locale's collation, and these two sets must not.
readonly OPEN_STOP_KEY_CHARS='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
readonly OPEN_STOP_NAME_CHARS=".${OPEN_STOP_KEY_CHARS}"

# is_open_stop_key <text> — <text> is an agent id that names a mark file as it is: one plain path segment
is_open_stop_key() {
  [[ -n "${1:-}" && "${#1}" -le "${OPEN_STOP_KEY_MAX}" && "${1}" != *[!${OPEN_STOP_KEY_CHARS}]* ]]
}

# set_open_stop_token <text> — sets open_stop_token to the first line of <text> as one printable token:
# every character outside OPEN_STOP_NAME_CHARS becomes "_", at most OPEN_STOP_NAME_MAX characters
open_stop_token=""
set_open_stop_token() {
  local text="${1:-}"
  text="${text%%$'\n'*}"
  text="${text//[!${OPEN_STOP_NAME_CHARS}]/_}"
  open_stop_token="${text:0:OPEN_STOP_NAME_MAX}"
}

# set_open_stop_mark <verdict> <agent id> <name> <stop reference> — one teammate stop: OPEN_STOP_OPEN writes
# the agent's mark, OPEN_STOP_DELIVERED removes it, any other verdict changes nothing. No mark is written
# when the agent's live-child marker is newer than <stop reference>, a file written when this stop's hook
# began: the agent started again while the stop was being read. Always status 0.
set_open_stop_mark() {
  local verdict="${1:-}" key="${2:-}"
  # shellcheck disable=SC2310  # a predicate — its status 1 is the do-nothing branch
  if [[ -z "${OPEN_STOP_DIR:-}" ]] || ! is_open_stop_key "${key}"; then return 0; fi
  case "${verdict}" in
    "${OPEN_STOP_DELIVERED}") delete_open_stop_mark "${key}" ;;
    "${OPEN_STOP_OPEN}")
      if [[ -n "${4:-}" && "${LIVE_CHILD_DIR:-}/${key}" -nt "${4}" ]]; then return 0; fi
      set_open_stop_token "${3:-}"
      { mkdir -p "${OPEN_STOP_DIR}" && printf '%s\n' "${open_stop_token}" >"${OPEN_STOP_DIR}/${key}"; } 2>/dev/null || true
      ;;
    *) ;;
  esac
  return 0
}

# delete_open_stop_mark <agent id> — removes the agent's mark when there is one. Always status 0.
delete_open_stop_mark() {
  local mark="${OPEN_STOP_DIR:-}/${1:-}"
  # shellcheck disable=SC2310  # a predicate — its status 1 is the do-nothing branch
  if [[ -z "${OPEN_STOP_DIR:-}" || ! -e "${mark}" ]] || ! is_open_stop_key "${1:-}"; then return 0; fi
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${mark}"; then
    rm -f -- "${mark:?}"
  fi || true
  return 0
}

# claim_open_stop_mark <agent id> — takes the agent's mark out of the store, so that of several callers
# reading it at once only one lists it: status 0 with open_stop_token set to the name it held, 1 when
# another caller took it first.
claim_open_stop_mark() {
  local mark="${OPEN_STOP_DIR}/${1}" claim="${OPEN_STOP_DIR}/${1}.$$" name=""
  mv -- "${mark}" "${claim}" 2>/dev/null || return 1
  IFS= read -r name <"${claim}" 2>/dev/null || true
  set_open_stop_token "${name}"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${claim}"; then
    rm -f -- "${claim:?}"
  fi || true
  return 0
}
