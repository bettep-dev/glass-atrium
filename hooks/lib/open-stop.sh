#!/usr/bin/env bash
# open-stop.sh — the open stop: a teammate that ended its turn with no completion block ever delivered in
# its transcript, or while a background command it started had not reported its end. Such a teammate stays
# idle until a message wakes it (the end of its own command does not), and its SubagentStop removes its
# live-child marker, so nothing else names it afterwards. Three files per agent id, all in OPEN_STOP_DIR:
#   <id>            the mark: the teammate's name as one token, then the reason word when it is
#                   OPEN_STOP_COMMAND; one line alone means OPEN_STOP_NO_BLOCK
#     written       track-outcome.sh, at an open SubagentStop it does not send back
#     listed        advisory-subagent-budget.sh, once, on the owning main session's next tool call
#     removed       by that listing · by agent-tracker.sh when the agent starts again · by track-outcome.sh
#                   at a later stop that is not open
#   <id>.sent       the send-back: track-outcome.sh returned the teammate to work at an open stop, and does
#                   it no second time while the file exists; removed at the agent's next start and at a stop
#                   that is not open. The host sends no SubagentStart for the continuation itself.
#   <id>.commands   the command ids an open stop already named, so one command opens one stop until the sweep
#                   removes the file; a command that never reports its end can then open one more
# enforce-commit-guard.sh sweeps all three past LIVE_CHILD_TTL_MIN. A mark's name has no dot, so the listing
# never takes the other two for one. An id or a name comes from hook input: it is matched or rewritten here,
# and never evaluated.
# Declaration-only. The sourcing hook loads hook-utils.sh first (OPEN_STOP_DIR, LIVE_CHILD_DIR, ga_guard_path);
# without it every function here does nothing.
# Bash 3.2+ (macOS stock).

# The two verdict words track-outcome.sh's parser prints for a teammate stop (its open_stop field).
readonly OPEN_STOP_OPEN=open
readonly OPEN_STOP_DELIVERED=delivered
# The two reasons a stop is open, as the listing prints them.
readonly OPEN_STOP_NO_BLOCK=no-block
readonly OPEN_STOP_COMMAND=command-unreported
# shellcheck disable=SC2034  # printed by track-outcome.sh
readonly OPEN_STOP_SEND_BACK_TEXT="This turn ended with no [COMPLETION] block delivered, or while a background command you started has not reported its end. Once you are idle, the end of that command does not wake you. Do one of these now: finish the work and deliver your [COMPLETION] block; or wait for your own command in the foreground, then finish; or report result: needs_context in your [COMPLETION] block. This note is sent once."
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

# set_open_stop_reason <verdict> <agent id> <stop reference> <command ids> — judges one teammate stop: sets
# open_stop_reason to why it is open, empty when it is not. A command among <command ids> (space-separated,
# unreported at this stop) can call for it, else <verdict> does: OPEN_STOP_OPEN is open, OPEN_STOP_DELIVERED
# is not and removes the agent's mark and send-back state, any other verdict changes nothing. Not open either
# when the agent's live-child marker is newer than <stop reference>, a file written when this stop's hook
# began: the agent started again while the stop was being read. Always status 0.
open_stop_reason=""
set_open_stop_reason() {
  local verdict="${1:-}" key="${2:-}" reason="${OPEN_STOP_NO_BLOCK}"
  open_stop_reason=""
  # shellcheck disable=SC2310  # a predicate — its status 1 is the do-nothing branch
  if [[ -z "${OPEN_STOP_DIR:-}" ]] || ! is_open_stop_key "${key}"; then return 0; fi
  # shellcheck disable=SC2310  # a predicate — its status 1 leaves the verdict as it is
  if has_open_command "${key}" "${4:-}"; then
    verdict="${OPEN_STOP_OPEN}"
    reason="${OPEN_STOP_COMMAND}"
  fi
  case "${verdict}" in
    "${OPEN_STOP_DELIVERED}")
      delete_open_stop_mark "${key}"
      delete_send_back "${key}"
      ;;
    "${OPEN_STOP_OPEN}")
      if [[ -n "${3:-}" && "${LIVE_CHILD_DIR:-}/${key}" -nt "${3}" ]]; then return 0; fi
      open_stop_reason="${reason}"
      ;;
    *) ;;
  esac
  return 0
}

# create_open_stop_mark <agent id> <name> <command ids> — the mark for open_stop_reason, and the ids it names.
# Always status 0.
create_open_stop_mark() {
  local lines
  set_open_stop_token "${2}"
  lines="${open_stop_token}"
  [[ "${open_stop_reason}" != "${OPEN_STOP_COMMAND}" ]] || lines+=$'\n'"${open_stop_reason}"
  { mkdir -p "${OPEN_STOP_DIR}" && printf '%s\n' "${lines}" >"${OPEN_STOP_DIR}/${1}"; } 2>/dev/null || return 0
  put_open_stop_commands "${1}" "${3}"
}

# put_open_stop_commands <agent id> <command ids> — adds the ids to those an open stop named. Always status 0.
put_open_stop_commands() {
  local known=""
  [[ -n "${2}" ]] || return 0
  IFS= read -r known 2>/dev/null <"${OPEN_STOP_DIR}/${1}.commands" || true
  printf '%s\n' "${known:+${known} }${2}" 2>/dev/null >"${OPEN_STOP_DIR}/${1}.commands" || true
}

# has_open_command <agent id> <command ids> — an unreported command makes this stop open: one no earlier open
# stop named, or any of them while the send-back they caused still stands.
has_open_command() {
  local known="" id ids
  [[ -n "${2}" ]] || return 1
  # shellcheck disable=SC2310  # a predicate — its status 1 is the look-further branch
  if is_sent_back "${1}"; then return 0; fi
  [[ ! -r "${OPEN_STOP_DIR}/${1}.commands" ]] || IFS= read -r known <"${OPEN_STOP_DIR}/${1}.commands" || true
  IFS=' ' read -r -a ids <<<"${2}"
  for id in "${ids[@]}"; do
    [[ " ${known} " == *" ${id} "* ]] || return 0
  done
  return 1
}

# is_sent_back <agent id> — an open stop sent this agent back to work, and it has not started again since
is_sent_back() {
  # shellcheck disable=SC2310  # a predicate — its status 1 is the no branch
  [[ -n "${OPEN_STOP_DIR:-}" ]] && is_open_stop_key "${1:-}" && [[ -e "${OPEN_STOP_DIR}/${1}.sent" ]]
}

# create_send_back <agent id> <command ids> — takes the one send-back this agent has, for an open stop that
# names those ids: status 0 when it was free, 1 when it is used or cannot be kept. The agent goes on working
# with no new SubagentStart, so no mark may name it, and its live-child marker, which the stop's other hook
# may have removed, is written again.
create_send_back() {
  (mkdir -p "${OPEN_STOP_DIR}" && set -o noclobber && : >"${OPEN_STOP_DIR}/${1}.sent") 2>/dev/null || return 1
  delete_open_stop_mark "${1}"
  put_open_stop_commands "${1}" "${2}"
  set_live_child_marker "${1}"
}

# set_live_child_marker <agent id> — the marker agent-tracker.sh writes at a start. Always status 0.
set_live_child_marker() {
  { mkdir -p "${LIVE_CHILD_DIR}" && : >"${LIVE_CHILD_DIR}/${1}"; } 2>/dev/null || true
}

# delete_open_stop_mark <agent id> — removes the agent's mark when there is one. Always status 0.
delete_open_stop_mark() {
  delete_open_stop_file "${1:-}" ""
}

# delete_send_back <agent id> — the agent may be sent back again. Always status 0.
delete_send_back() {
  delete_open_stop_file "${1:-}" .sent
}

# delete_open_stop_file <agent id> <suffix> — removes one of the agent's files when it exists. Always status 0.
delete_open_stop_file() {
  local target="${OPEN_STOP_DIR:-}/${1}${2}"
  # shellcheck disable=SC2310  # a predicate — its status 1 is the do-nothing branch
  if [[ -z "${OPEN_STOP_DIR:-}" || ! -e "${target}" ]] || ! is_open_stop_key "${1}"; then return 0; fi
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${target}"; then
    rm -f -- "${target:?}"
  fi || true
  return 0
}

# claim_open_stop_mark <agent id> — takes the agent's mark out of the store, so that of several callers
# reading it at once only one lists it: status 0 with open_stop_token set to the name it held and
# open_stop_reason to its reason, 1 when another caller took it first.
claim_open_stop_mark() {
  local mark="${OPEN_STOP_DIR}/${1}" claim="${OPEN_STOP_DIR}/${1}.$$" name="" reason=""
  mv -- "${mark}" "${claim}" 2>/dev/null || return 1
  { IFS= read -r name && IFS= read -r reason; } 2>/dev/null <"${claim}" || true
  set_open_stop_token "${name}"
  open_stop_reason="${OPEN_STOP_NO_BLOCK}"
  [[ "${reason}" != "${OPEN_STOP_COMMAND}" ]] || open_stop_reason="${reason}"
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${claim}"; then
    rm -f -- "${claim:?}"
  fi || true
  return 0
}
