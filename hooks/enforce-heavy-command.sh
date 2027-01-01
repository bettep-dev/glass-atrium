#!/usr/bin/env bash
# enforce-heavy-command.sh — PreToolUse(Bash) gate: a heavy command started outside a heavy slot of scripts/ga-wait.sh
# is refused whatever the state of the machine, so that heavy runs hold a slot and are counted; the refusal names the
# call to use. A session, its agents and those of a workflow are judged alike.
#
# Which commands are heavy: heavy_commands of [load_limit] in config.toml, without it the list of config.toml.example.
# How the command is read, and what that reading does not see: lib/heavy_command.py. FIRST_LOOK_AWK spares most calls
# the start of that judge.
# A test run that is not refused as a heavy command is judged for its width, inside a heavy slot too: what is wide, and
# where a wide one is refused or only advised against, lib/wide_tests.py; wide_tests of [load_limit] sets it.
# Never refused: a call this hook could not judge — a list or a judge that cannot be read, a fault of its own; no folder
# in the call, for the width — and any call on an install without the helper. A helper that is there and cannot start is
# not looked for: the call that the refusal names then ends in the helper's own error.
#
# Log: one line per test run judged for its width in WIDTH_LOG — time and the judge's line, or UNJUDGED_LINE where that
# judge failed on a command that can hold a test run; never a part of the command.
# Off switch of the whole hook: GA_MACHINE_GATE_OFF, as for enforce-machine-load.sh.
# Exit codes: 0 = the call goes on, a wide one with the advice as additionalContext · 2 = refused, with the reason and
# the way out as plain text on stderr.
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
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/atrium-config.sh
source "${_HOOK_UTILS_SCRIPTS_LIB}/atrium-config.sh"

# TUNE: seconds a judge may take; a longer run counts as no verdict
readonly JUDGE_SECS=10
# TUNE: more test files than this make a test run wide
readonly WIDE_CAP=20
# The calls that run tests, written like heavy_commands; python stands for one with a version in its name too
readonly TEST_CALLS="bats, pytest, python -m pytest, python -m unittest, node --test, tsx --test, npx tsx --test, \
npm test, npm run test, pnpm test, yarn test, npx vitest, npx jest, npx playwright test"
# ponytail: grows without a limit, by some megabytes a year; rotate it once something reads the count
readonly WIDTH_LOG="${HOOK_LOG_DIR}/test-width.log"
readonly UNJUDGED_LINE="verdict=unjudged kind=- width=- word=- project=-"
# Prints "light" for a command that a judge cannot find on its list: no entry of the list has all its words in the text.
# A judge drops quotes, backslashes, the $ ahead of a quote, line ends and tabs out of a word and nothing else, so the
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

refuse() {
  _hook_emit_line "$1"
  trap - EXIT
  exit 2
}

# Ends the hook for a heavy command outside a heavy slot.
refuse_heavy() {
  local refusal
  refusal="Heavy commands run in a slot of this machine, so this one was not started."
  refusal+=" Use ${heavy_call}; it starts once a slot is free and the machine has room."
  refusal+=" <command> is one program with its words; a longer shell line goes in as bash -c '<line>'."
  refusal+=" A new call joins the line at its end. For a wait that may pass ten minutes, start this call once in the"
  refusal+=" background with a longer --max-wait (run --max-wait <seconds> heavy), and wait for it without ending your turn."
  refuse "${refusal} Give the call the longest time limit your shell takes."
}

# <list of commands> → "light" where FIRST_LOOK_AWK finds no entry of the list in the command
# 2>/dev/null, here and below: an error text could carry a part of the command
get_first_look() {
  LC_ALL=C awk "${FIRST_LOOK_AWK}" "$1" <<<"${command}" 2>/dev/null || true
}

# Prints UNJUDGED_LINE for a command that can hold a test run: with no line at all a judge that fails would look like a
# session that runs no tests.
print_unjudged_line() {
  [[ "$(get_first_look "${TEST_CALLS}")" == light ]] || (printf '%s\n' "${UNJUDGED_LINE}") || true
}

# Prints the line on the width of the test run, nothing where there is none.
get_width_line() {
  local folder mode
  mode="$(atrium_toml_get '[load_limit]' wide_tests)"
  mode="${mode//[\"\']/}"
  folder="$(hook_get_field "${input}" cwd)"
  [[ "${mode}" != off && -n "${folder}" ]] || return 0
  [[ "${mode}" == advise ]] || mode=refuse
  run_with_deadline "${JUDGE_SECS}" python3 -I -S "${BASH_SOURCE%/*}/lib/wide_tests.py" \
    "${TEST_CALLS}" "${WIDE_CAP}" "${mode}" "${folder}" <<<"${command}" 2>/dev/null || print_unjudged_line
}

# <the judge's line>. A record that cannot be written changes no verdict.
put_width_record() {
  local stamp
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || stamp=unknown-time
  mkdir -p -- "${WIDTH_LOG%/*}" 2>/dev/null || return 0
  (printf '%s %s\n' "${stamp}" "$1") 2>/dev/null >>"${WIDTH_LOG}" || true
}

# <the judge's line> → ends the hook for a refused test run, adds the advice for one that is only advised against
apply_width_verdict() {
  local wide own_tests refusal advice
  wide="This command runs a whole test suite, a folder or a pattern of tests, or more than ${WIDE_CAP} test files"
  printf -v own_tests '%q lists the shell and Python ones it finds by name and by reference, which may not be all.' \
    "${root}/scripts/ga-tests.sh"
  case "$1" in
    verdict=refused*word=empty\ *) refuse "GA_WIDE_TESTS needs a reason, so the command was not started." ;;
    verdict=refused\ *)
      refusal="${wide}, so it was not started. Name the test files of your change: ${own_tests}"
      refusal+=" A run this wide belongs to the step briefed for the merge into main, or to the step that .ga-tests"
      refusal+=" names: there use GA_WIDE_TESTS='<reason>' ${heavy_call}, with that word in front of ga-wait.sh"
      refuse "${refusal} and never behind its --."
      ;;
    verdict=advised\ *)
      advice="${wide}. After a change its own tests are enough: ${own_tests}"
      hook_add_advisory "${advice} The whole suite runs once, right before a merge into main."
      ;;
    *) ;;
  esac
}

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n input command
input="$(hook_read_input)"
command="$(hook_get_tool_input "${input}" command)"
[[ -n "${command}" ]] || exit 0

root="$(cd -- "${_HOOK_UTILS_SCRIPTS_LIB}/../.." && pwd)"
[[ -x "${root}/scripts/ga-wait.sh" ]] || exit 0
# The call both refusals name, with the helper's whole path: no session needs it on its PATH.
printf -v heavy_call '%q run heavy -- <command>' "${root}/scripts/ga-wait.sh"

heavy="$(atrium_toml_get '[load_limit]' heavy_commands)"
# quotes left in the value are TOML's, no part of an entry; an array is no list the judge can read
heavy="${heavy//[\"\']/}"
[[ -n "${heavy}" && "${heavy}" != \[* ]] \
  || heavy="$(ATRIUM_CONFIG_TOML="${root}/config.toml.example" atrium_toml_get '[load_limit]' heavy_commands)"
first_look="$(get_first_look "${heavy},${TEST_CALLS}")"
[[ "${first_look}" != light ]] || exit 0

if run_with_deadline "${JUDGE_SECS}" python3 -I -S "${BASH_SOURCE%/*}/lib/heavy_command.py" "${heavy}" \
  <<<"${command}" 2>/dev/null; then
  refuse_heavy
fi

width_line="$(get_width_line)"
if [[ -n "${width_line}" ]]; then
  put_width_record "${width_line}"
  apply_width_verdict "${width_line}"
fi
hook_flush_advisory PreToolUse
