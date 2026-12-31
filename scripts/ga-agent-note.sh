#!/usr/bin/env bash
# ga-agent-note.sh — leaves one short note for a running agent of this session. hooks/advisory-subagent-budget.sh shows it
# to that agent once, at its next tool call; what may reach the agent, and in which frame, is decided there.
# usage() below is the contract. A note is information: nothing here blocks a call or grants anything.
# SC2310: the functions called in conditions answer by their status.
# shellcheck disable=SC2310
set -Eeuo pipefail
IFS=$'\n\t'

# the real folder: a linked copy has no hooks/ beside it
SELF="$(readlink -f -- "${BASH_SOURCE[0]}")" || SELF="${BASH_SOURCE[0]}"
readonly SELF
# shellcheck source-path=SCRIPTDIR source=../hooks/hook-utils.sh
source "${SELF%/*}/../hooks/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=../hooks/lib/machine-state.sh
source "${SELF%/*}/../hooks/lib/machine-state.sh"

# One file per agent id, named by it, closed to other accounts.
readonly NOTE_DIR="${HOOK_DATA_DIR}/agent-notes"
# TUNE: characters. With its frame a note stays far below the 10,000 the host shows of one hook's context.
readonly NOTE_LIMIT=2000
readonly EXIT_USAGE=64 EXIT_UNSAVED=73 EXIT_REFUSED=77
# get_text answers a text that cannot be a note with one of these.
readonly TEXT_EMPTY=3 TEXT_LONG=4

usage() {
  cat <<TEXT
Usage:
  ga-agent-note.sh <agent id> <text>
  ga-agent-note.sh <agent id>              the text comes from stdin

Leaves a note for a running agent of this session. The agent sees it once, at its next tool call, as information: a note
stops nothing, approves nothing and changes none of the agent's tools or permissions.

  <agent id>  as the start of the agent returned it: letters, digits, _ and -
  <text>      ${NOTE_LIMIT} characters at most, line breaks included. A control character or an invisible one is shown as a
              space, < and > as ‹ and ›

No secret belongs in a note. A text given as an argument stands in the process list while the command runs; the stdin
form keeps it off the command line.

One note waits per agent: a new one takes the place of one the agent has not seen. An agent that makes no further tool
call never sees it, and a note still waiting when its agent ends is removed: what must not be lost goes as a message too.

Exit status: 0 the note waits · ${EXIT_USAGE} usage, no text or too long a text · ${EXIT_UNSAVED} the note could not be saved ·
${EXIT_REFUSED} refused: the agent does not run, another session started it, or the hook that shows notes is off
TEXT
}

# Ends the command with status $1 and the reason $2.
fail() {
  (printf 'ga-agent-note: %s\n' "$2") >&2 || true
  exit "$1"
}

require_arguments() {
  [[ $# -eq 1 || $# -eq 2 ]] || fail "${EXIT_USAGE}" "error: give one agent id and one text (see --help)"
  # shellcheck disable=SC2312  # a failed transform is a different text, and so refused
  [[ -n "$1" && "$1" == "$(hook_path_safe_key "$1")" ]] \
    || fail "${EXIT_USAGE}" "error: an agent id is letters, digits, _ and - (see --help)"
  [[ $# -eq 2 || ! -t 0 ]] || fail "${EXIT_USAGE}" "error: no text (see --help)"
}

# The value of line $2 in the live-child marker of agent $1; nothing without one (hook-utils.sh → LIVE_CHILD_DIR).
get_marker_value() {
  sed -n "s/^$2=//p" "${LIVE_CHILD_DIR}/$1" 2>/dev/null || true
}

# Whether agent $1 counts as running: its marker is one that hook_find_live_children lists.
is_running() {
  local boot live
  boot="$(machine_get_boot)"
  live="$(hook_find_live_children "${boot}")" || return 1
  [[ $'\n'"${live}"$'\n' == *$'\n'"${LIVE_CHILD_DIR}/$1"$'\n'* ]]
}

# Ends the command unless the hook shows notes, agent $1 runs and this shell's session started it.
require_own_agent() {
  local session
  [[ -z "${SUBAGENT_TOOL_BUDGET_OFF:-}" ]] \
    || fail "${EXIT_REFUSED}" "refused: SUBAGENT_TOOL_BUDGET_OFF turns off the hook that shows notes"
  is_running "$1" || fail "${EXIT_REFUSED}" "refused: no agent with this id is running; send it a message instead"
  session="$(get_marker_value "$1" session)"
  [[ -n "${session}" && "${CLAUDE_CODE_SESSION_ID:-}" == "${session}" ]] \
    || fail "${EXIT_REFUSED}" "refused: only the session that started this agent may leave it a note"
}

# stdin → the text of a note, or status TEXT_EMPTY or TEXT_LONG. At most four bytes a character, and the shell's line break.
get_text() {
  python3 -I -S -c '
import sys, unicodedata

limit, empty, long = map(int, sys.argv[1:4])
raw = sys.stdin.buffer.read(limit * 4 + 2)
text = raw.decode("utf-8", "replace").strip()
if len(raw) > limit * 4 + 1 or len(text) > limit:
    sys.exit(long)
if all(unicodedata.category(char)[0] in "CZ" for char in text):
    sys.exit(empty)
sys.stdout.buffer.write(text.encode())
' "${NOTE_LIMIT}" "${TEXT_EMPTY}" "${TEXT_LONG}"
}

# Ends the command for status $1 of get_text, unless it is 0.
require_text() {
  case "$1" in
    0) ;;
    "${TEXT_EMPTY}") fail "${EXIT_USAGE}" "error: no text (see --help)" ;;
    "${TEXT_LONG}") fail "${EXIT_USAGE}" "error: a note has ${NOTE_LIMIT} characters at most" ;;
    *) fail "${EXIT_UNSAVED}" "error: the note could not be saved" ;;
  esac
}

# Creates the folder where it is missing; status 1 = it cannot be kept closed to other accounts.
create_note_dir() {
  mkdir -p -- "${NOTE_DIR}" && [[ ! -L "${NOTE_DIR}" && -O "${NOTE_DIR}" ]] && chmod 700 "${NOTE_DIR}"
}

# Saves text $2 as the note of agent $1, whole by a rename. The head names the run it is for: the hook compares it.
set_note() {
  local draft started
  started="$(get_marker_value "$1" started)"
  create_note_dir && draft="$(mktemp "${NOTE_DIR}/$1.XXXXXX")" || return 1
  if printf 'agent=%s\nsession=%s\nstarted=%s\n\n%s\n' "$1" "${CLAUDE_CODE_SESSION_ID}" "${started}" "$2" >"${draft}" \
    && mv -f -- "${draft}" "${NOTE_DIR}/$1"; then
    return 0
  fi
  if ga_guard_path "${draft}"; then rm -f -- "${draft:?}"; fi
  return 1
}

main() {
  local text status=0 earlier=""
  if [[ "${1:-}" == -h || "${1:-}" == --help ]]; then
    usage
    return 0
  fi
  require_arguments "$@"
  umask 077
  require_own_agent "$1"
  if [[ $# -eq 2 ]]; then text="$(get_text <<<"$2")"; else text="$(get_text)"; fi || status=$?
  require_text "${status}"
  [[ ! -e "${NOTE_DIR}/$1" ]] || earlier=" It takes the place of one the agent had not seen."
  set_note "$1" "${text}" || fail "${EXIT_UNSAVED}" "error: the note could not be saved"
  (printf 'The note waits: agent %s sees it at its next tool call.%s\n' "$1" "${earlier}") || true
}

main "$@"
