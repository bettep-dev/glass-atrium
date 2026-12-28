#!/bin/bash -p
# host-check.sh — the check after a host update: opens one session of the installed host in a pseudo-terminal that
# nobody watches. No key is ever sent to it. The end of all it started is the watcher's work (host-check-watch.sh).
#
# Takes no argument. Says one line on standard output, a fixed sentence without a path, an account or words of the host,
# and keeps the end of each run in the count of starts. Exit codes: 0 = passed · 1 = failed, a difference was seen · 2 =
# the run ended without a result · 3 = nothing was started
# shellcheck disable=SC2310,SC2312  # a failing question is an answer: it refuses the start or ends the run
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
# until a run begins, whatever ends this program means that nothing was started
trap 'exit 3' EXIT
# the words of a failing command can name the home folder, and what this program says is kept in logs
exec 2>/dev/null
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"

terminal="" result="" reason="" starts="" day="" version="" steady=""

die() {
  /usr/bin/printf 'host check not started: %s\n' "$1" || true
  exit 3
}

# get_switch_reason <what get_switch says> — why the check may not act then
get_switch_reason() {
  case "$1" in
    changed) printf 'a file of it changed after it was switched on\n' ;;
    *) printf 'its switch is off\n' ;;
  esac
}

# another copy has the same bytes, but not the place the owner approved
check_place() {
  local home="" switch
  [[ "${CHECK_HOME}" != /* ]] || home="$(cd -P -- "${CHECK_HOME}" && pwd -P)" || true
  [[ -n "${home}" ]] || die 'the home folder cannot be read'
  [[ "${CHECK_CODE}" == "${home}/.glass-atrium/hooks/lib" ]] || die 'this is not the installed copy'
  switch="$(get_switch)" || true
  [[ "${switch}" == on ]] || die "$(get_switch_reason "${switch}")"
  if ! set_check_finding; then
    put_setup_state not-set-up || true
    die "${CHECK_FINDING}. ${CHECK_NEXT}"
  fi
  set_host || die "${CHECK_FINDING}"
}

# ending the run's groups must not reach the caller
set_own_group() {
  local group
  group="$(/bin/ps -o pgid= -p "$$")"
  if [[ "${group//[[:space:]]/}" != "$$" ]]; then
    exec /usr/bin/perl -e 'setpgrp(0, 0) or exit 3; exec { $ARGV[0] } @ARGV; exit 3' /bin/bash -p "${CHECK_CODE}/host-check.sh"
  fi
}

# A run whose starter and watcher are both gone left its folder behind, perhaps its processes, and no end in the count.
delete_leftover() {
  local kept
  if [[ -e "${CHECK_RUN}" || -L "${CHECK_RUN}" ]]; then
    end_run || die 'something of an earlier run is still there'
  fi
  IFS=' ' read -r _ _ _ kept _ <<<"$(get_runs | tail -n 1)"
  if [[ "${kept}" == open ]]; then
    put_end '' none 'the check and its watcher were both gone' || die 'the end of an earlier run cannot be kept'
  fi
}

check_folder_empty() {
  local entries
  entries="$(ls -A -- "${CHECK_FOLDER}")" || die 'its folder cannot be read'
  [[ -z "${entries}" ]] || die 'its folder is not empty'
}

# get_run_count <runs> <column> <value> [<result>] — how many of the lines of get_runs hold the value there, and that result
get_run_count() {
  LC_ALL=C awk -v column="$2" -v value="$3" -v result="${4:-}" '
    $column == value && (result == "" || $4 == result) { found++ }
    END { print found + 0 }' <<<"$1"
}

# get_host_version — what the installed host says of itself
get_host_version() {
  local said
  said="$(ask_host --version)" || return 1
  said="${said%%[[:space:]]*}"
  [[ "${said}" =~ ${CHECK_VERSION_FORM} ]] && printf '%s\n' "${said}"
}

# Nothing tells one start from another, so each limit holds for every start, whoever makes it.
check_limits() {
  local runs state asked same_day same_version failed
  runs="$(get_runs)" || die 'its count of starts cannot be read'
  starts="${runs##*$'\n'}"
  starts="${starts%% *}"
  day="$(get_day)"
  same_day="$(get_run_count "${runs}" 2 "${day}")"
  ((same_day < CHECK_DAY_STARTS)) || die 'it was started today already'
  # one question a day, until the set-up has noted that the profile is signed in
  IFS=' ' read -r state _ asked <<<"$(get_setup_state)"
  [[ "${asked}" != "${day}" ]] || check_sign_in "${state}" 'earlier today'
  version="$(get_host_version)" || die 'the host does not say its version'
  failed="$(get_run_count "${runs}" 3 "${version}" failed)"
  ((failed == 0)) || die 'it failed on this version of the host already'
  same_version="$(get_run_count "${runs}" 3 "${version}")"
  ((same_version < CHECK_VERSION_STARTS)) || die "it was started ${CHECK_VERSION_STARTS} times on this version of the host already"
}

# check_sign_in <state of the set-up> [<when the host was asked, unless now>] — ends the start at one that names no sign-in
check_sign_in() {
  case "$1" in
    signed-in | not-set-up) ;;
    not-signed-in) die "its profile is not signed in${2:+, as the host said $2}. ${CHECK_NEXT}" ;;
    *) die "the host does not say whether its profile is signed in${2:+, asked $2}. ${CHECK_NEXT}" ;;
  esac
}

ask_sign_in() {
  local state
  state="$(get_sign_in)"
  [[ "${state}" == signed-in ]] || put_setup_state "${state}" || true
  check_sign_in "${state}"
}

# after the last question to the host and before anything of the run exists, so that no end of it can take the start back
add_start() {
  starts=$((starts + 1))
  printf '%s %s %s\n' "${starts}" "${day}" "${version}" >>"${CHECK_STARTS}" || die 'the start cannot be counted'
}

# in a session of its own and no child of the starter, so that no end of the run ends it
start_watcher() {
  /usr/bin/perl -MPOSIX=setsid -e 'defined(my $child = fork) or exit 1; exit 0 if $child; setsid() or exit 1; exec { $ARGV[0] } @ARGV; exit 1' \
    /bin/bash -p "${CHECK_CODE}/host-check-watch.sh" </dev/null >"${CHECK_RUN}/watcher.log" 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if is_watched; then return 0; fi
    sleep 0.5
  done
  return 1
}

# The terminal tool turns a closed input into an end-of-file key. Its input is a pipe whose other end it holds itself,
# so that end stays open and silent for as long as the tool lives, whatever happens to the starter.
open_session() {
  local program=(/bin/bash -p "${CHECK_CODE}/host-check-session.sh") tool line
  if [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]]; then
    tool=(/usr/bin/script -q -F "${CHECK_RUN}/screen" "${program[@]}")
  else
    # the tool there takes the program as one line for a shell
    printf -v line '%q ' "${program[@]}"
    tool=(/usr/bin/script -q -f -c "${line}" "${CHECK_RUN}/screen")
  fi
  # shellcheck disable=SC2016  # perl's own variables
  SHELL=/bin/bash /usr/bin/perl -MPOSIX=dup2 -e '
    my ($in, $hold) = POSIX::pipe();
    defined $hold && dup2($in, 0) && dup2($hold, 9) or die "no silent input: $!\n";
    $_ > 2 && $_ != 9 && POSIX::close($_) for $in, $hold;
    exec { $ARGV[0] } @ARGV or die "$ARGV[0]: $!\n"' "${tool[@]}" </dev/null 8<&- >/dev/null 2>"${CHECK_RUN}/terminal.log" &
  terminal=$!
  # no message of the shell about its end
  disown "${terminal}"
  add_process "${terminal}"
}

# The words on the screen are placed by moves of the cursor → compared by their letters alone.
is_prompt_on_screen() {
  /usr/bin/perl -e 'local $/; $_ = <STDIN> // ""; s/\e\][^\a\e]*(\a|\e\\)//g; s/\e\[[0-9;?<>=]*[ -\/]*[@-~]//g; s/[^A-Za-z]//g;
    exit(/oneyoutrust|itrustthisfolder|doyoutrust|selectloginmethod|pastecodehere|pleaserunlogin|notloggedin|choosethetextstyle/i ? 0 : 1)' \
    <"${CHECK_RUN}/screen"
} 2>/dev/null

# get_answered_end — how a run ends whose calls are all answered
get_answered_end() {
  if [[ "$(get_session_version "${CHECK_CALLS}")" == "${version}" ]]; then
    printf 'passed every call was answered, and nothing different was seen\n'
  else
    printf 'none the version of the host is not certain\n'
  fi
}

# get_end — how the run ends now, as "<result> <reason>"; nothing while it goes on
get_end() {
  local difference switch
  switch="$(get_switch)" || true
  if difference="$(get_difference)"; then
    printf 'failed %s\n' "${difference}"
  elif [[ "${switch}" != on ]]; then
    printf 'none %s\n' "$(get_switch_reason "${switch}")"
  elif is_prompt_on_screen; then
    printf 'none a trust or sign-in prompt appeared, and nobody answered it. %s\n' "${CHECK_NEXT}"
  elif ! kill -0 "${terminal}" 2>/dev/null; then
    printf 'none the session ended by itself\n'
  elif ! is_watched; then
    printf 'none the watcher was gone\n'
  elif ! is_time_left "${CHECK_RUN_S}"; then
    printf 'none the time was over\n'
  elif set_card && ((CARD_INDEX == CHECK_CALLS)); then
    get_answered_end
  fi
}

# Whatever stopped the starter: the watcher ends the rest, and without a watcher the starter does. Only then is the result
# certain, as nothing of the run can act any more.
# shellcheck disable=SC2329  # called by the EXIT trap
finish() {
  local waited=0
  trap '' INT TERM HUP
  set +e
  { : >"${CHECK_RUN}/asked"; } 2>/dev/null
  while is_watched && ((waited < 12)); do
    sleep 1
    waited=$((waited + 1))
  done
  if [[ -e "${CHECK_RUN}" ]] && ! end_run "$$"; then
    [[ "${result}" == failed ]] || result=none
    reason="${reason:+${reason}; }something of the run is still there"
  fi
  if ! put_end "${steady}" "${result:-none}" "${reason:-it was stopped by an error or a signal}"; then
    [[ "${RUN_RESULT}" == failed ]] || RUN_RESULT=none
    RUN_REASON="${RUN_REASON}; its end could not be kept"
  fi
  report
}

# shellcheck disable=SC2329  # called by finish
report() {
  local words='without a result' code=2
  case "${RUN_RESULT}" in
    passed) words=passed code=0 ;;
    failed) words=failed code=1 ;;
    *) ;;
  esac
  /usr/bin/printf 'host check %s on %s (run %s, %s s): %s\n' "${words}" "${version}" "${starts}" "${RUN_S}" "${RUN_REASON}" || true
  exit "${code}"
}

(($# == 0)) || die 'it takes no argument'
check_place
set_own_group
set_lock || die 'another run of it, or its set-up, is under way'
delete_leftover
check_folder_empty
is_refusal_in_place || die 'its refusal of every call is not in place'
check_limits
ask_sign_in
add_start

mkdir -- "${CHECK_RUN}"
trap finish EXIT
trap 'exit 2' INT TERM HUP
add_process "$$"
session="$(/usr/bin/uuidgen | tr '[:upper:]' '[:lower:]')"
boot="$(get_boot)"
steady="$(get_steady_s)"
put_card "${starts}" "${session}" "${steady} ${boot}" 0
if start_watcher; then
  open_session
  while [[ -z "${reason}" ]]; do
    sleep 1 || true
    IFS=' ' read -r result reason <<<"$(get_end)"
  done
  # at once: the starter can be killed before the run is over
  [[ "${result}" != failed ]] || put_end "${steady}" failed "${reason}"
else
  reason='the watcher did not start, so no session was opened'
fi
