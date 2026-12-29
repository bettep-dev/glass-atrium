#!/usr/bin/env bash
# enforce-heavy-command.sh — PreToolUse(Bash) gate: a heavy command started outside a heavy slot of scripts/ga-wait.sh
# is refused on a full machine and pointed to that helper on any other. Which machine is full: lib/machine-state.sh →
# machine_get_full_reason. A session, its agents and those of a workflow are judged alike.
#
# Which commands are heavy: heavy_commands of [load_limit] in config.toml, without it the list of config.toml.example.
# How the command is read, and what that reading does not see: lib/heavy_command.py. FIRST_LOOK_AWK spares most calls
# the start of that judge.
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
# Prints "light" for a command that the judge cannot find heavy: no entry of the list has all its words in the text.
# The judge drops quotes, backslashes, the $ ahead of a quote, line ends and tabs out of a word and nothing else, so the
# text without them still holds every word that the judge reads. Where that does not hold it stays silent and the judge
# decides: a $'…' that can turn a letter into a line end, and a list with any character but the plain ones named here.
# shellcheck disable=SC2016  # awk program text
readonly FIRST_LOOK_AWK='
BEGIN { list = ARGV[1]; ARGC = 1 }
{ has_escape = has_escape || /\\/; gsub(/[\\"\t]/, ""); text = text $0 }
END {
  if (list ~ /[^A-Za-z0-9_.\/:=@%+, -]/ || (has_escape && index(text, "$\047"))) exit
  gsub(/[$\047]/, "", text)
  entries = split(list, entry, ",")
  for (i = 1; i <= entries; i++) {
    words = split(entry[i], word, " ")
    sub(/.*\//, "", word[1])
    found = 0
    for (j = 1; j <= words; j++) found += word[j] == "" || index(text, word[j]) > 0
    if (words && found == words) exit
  }
  print "light"
}'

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
# 2>/dev/null, here and below: an error text could carry a part of the command
first_look="$(LC_ALL=C awk "${FIRST_LOOK_AWK}" "${heavy}" <<<"${command}" 2>/dev/null || true)"
[[ "${first_look}" != light ]] || exit 0
run_with_deadline "${JUDGE_SECS}" python3 -I -S "${BASH_SOURCE%/*}/lib/heavy_command.py" "${heavy}" \
  <<<"${command}" 2>/dev/null || exit 0

printf -v wait_call '%q run heavy -- <command>' "${root}/scripts/ga-wait.sh"
reason="$(machine_get_full_reason)"
if [[ -n "${reason}" ]]; then
  printf -v refusal 'This machine is full: %s. The command was not started. Use %s; it starts when there is room.' \
    "${reason}" "${wait_call}"
  _hook_emit_line "${refusal}"
  trap - EXIT
  exit 2
fi
hook_add_advisory "Heavy commands wait for a place: ${wait_call}."
hook_flush_advisory PreToolUse
