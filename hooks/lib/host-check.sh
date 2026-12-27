#!/bin/bash -p
# host-check.sh — the check after a host update: opens one session of the installed host in a pseudo-terminal that
# nobody watches. No key is ever sent to it. The end of all it started is the watcher's work (host-check-watch.sh).
#
# Takes no argument. Exit codes: 2 = the run ended without a result · 3 = nothing was started
# shellcheck disable=SC2310,SC2312  # a failing question is an answer: it refuses the start or ends the run
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
# until a run begins, whatever ends this program means that nothing was started
trap 'exit 3' EXIT
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"

terminal="" reason="" starts="" day="" version=""

die() {
  /usr/bin/printf 'host check not started: %s\n' "$1" >&2 || true
  exit 3
}

# another copy has the same bytes, but not the place the owner approved
check_place() {
  local home=""
  [[ "${CHECK_HOME}" != /* ]] || home="$(cd -P -- "${CHECK_HOME}" && pwd -P)" || true
  [[ -n "${home}" ]] || die 'the home folder cannot be read'
  [[ "${CHECK_CODE}" == "${home}/.glass-atrium/hooks/lib" ]] || die 'this is not the installed copy'
  [[ -n "$(get_check_profile)" ]] || die 'no profile of the host is named for it'
  [[ -f "${CHECK_SETTINGS}" ]] || die 'its settings file is missing'
  mkdir -p -- "${CHECK_FOLDER}" || die 'its folder cannot be made'
  [[ "$(cd -P -- "${CHECK_FOLDER}" && pwd -P)" == "${home}/${CHECK_FOLDER#"${CHECK_HOME}/"}" ]] \
    || die 'a link stands on the way to its folder'
  set_profile || die "its named profile is not a folder that the check alone uses: $(get_check_profile)"
  set_host || die 'the host is not installed in a known place'
}

# ending the run's groups must not reach the caller
set_own_group() {
  local group
  group="$(/bin/ps -o pgid= -p "$$")"
  if [[ "${group//[[:space:]]/}" != "$$" ]]; then
    exec /usr/bin/perl -e 'setpgrp(0, 0) or exit 3; exec { $ARGV[0] } @ARGV; exit 3' /bin/bash -p "${CHECK_CODE}/host-check.sh"
  fi
}

# The lock lies on the open folder: the starter and the watcher hold it, and it ends with the last of them.
set_lock() {
  exec 8<"${CHECK_FOLDER}"
  /usr/bin/perl -e 'use Fcntl ":flock"; open my $folder, "<&=", 8 or exit 1; flock $folder, LOCK_EX | LOCK_NB or exit 1' \
    || die 'another run is under way'
}

# A run whose starter and watcher are both gone left its folder behind, and perhaps its processes.
delete_leftover() {
  [[ -e "${CHECK_RUN}" || -L "${CHECK_RUN}" ]] || return 0
  end_run || die 'something of an earlier run is still there'
}

check_folder_empty() {
  local entries
  entries="$(ls -A -- "${CHECK_FOLDER}")" || die 'its folder cannot be read'
  [[ -z "${entries}" ]] || die "its folder is not empty: ${CHECK_FOLDER}"
}

# get_start_count [<column> <value>] — the starts in the count, or those with the value there; status 1 unless every line is
# whole and carries its own number
get_start_count() {
  [[ -e "${CHECK_STARTS}" || -L "${CHECK_STARTS}" ]] || { printf '0\n' && return 0; }
  [[ -f "${CHECK_STARTS}" && ! -L "${CHECK_STARTS}" ]] || return 1
  LC_ALL=C awk -v column="${1:-0}" -v value="${2:-}" -v version="${CHECK_VERSION_FORM}" '
    NF != 3 || $1 != NR || $2 !~ /^20[0-9][0-9]-[01][0-9]-[0-3][0-9]$/ || $3 !~ version { bad = 1; exit }
    column == 0 || $column == value { found++ }
    END { if (bad) exit 1; print found + 0 }' "${CHECK_STARTS}"
}

# get_host_version — what the installed host says of itself; no session opens for it, and an alarm ends one that hangs
get_host_version() {
  local said
  # shellcheck disable=SC2016  # perl's own variables
  said="$(cd -- "${CHECK_FOLDER}" && /usr/bin/perl -e 'alarm shift; exec { $ARGV[0] } @ARGV; exit 1' \
    "${CHECK_VERSION_S}" "${CHECK_HOST[@]}" --version </dev/null 2>/dev/null 8<&-)" || return 1
  said="${said%%[[:space:]]*}"
  [[ "${said}" =~ ${CHECK_VERSION_FORM} ]] && printf '%s\n' "${said}"
}

# Nothing tells one start from another, so each limit holds for every start, whoever makes it.
check_limits() {
  local unread="its count of starts cannot be read: ${CHECK_STARTS}" same_day same_version
  day="$(/usr/bin/env -i /bin/date +%F)"
  starts="$(get_start_count)" || die "${unread}"
  same_day="$(get_start_count 2 "${day}")" || die "${unread}"
  ((same_day < CHECK_DAY_STARTS)) || die 'it was started today already'
  version="$(get_host_version)" || die 'the host does not say its version'
  same_version="$(get_start_count 3 "${version}")" || die "${unread}"
  ((same_version < CHECK_VERSION_STARTS)) || die "it was started ${CHECK_VERSION_STARTS} times on this version of the host already"
}

# before anything of the run exists, so that no end of it can take the start back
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

# get_end_reason — why the run ends now; nothing while it goes on
get_end_reason() {
  if is_prompt_on_screen; then
    printf 'a trust or sign-in prompt appeared, and nobody answered it'
  elif ! kill -0 "${terminal}" 2>/dev/null; then
    printf 'the session ended by itself'
  elif ! is_watched; then
    printf 'the watcher was gone'
  elif ! is_time_left "${CHECK_RUN_S}"; then
    printf 'the time was over'
  fi
}

# Whatever stopped the starter: the watcher ends the rest, and without a watcher the starter does.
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
    reason="${reason:+${reason}; }something of the run is still there"
  fi
  /usr/bin/printf 'host check without a result: %s\n' "${reason:-it was stopped by an error or a signal}" || true
  exit 2
}

(($# == 0)) || die 'it takes no argument'
check_place
set_own_group
set_lock
delete_leftover
check_folder_empty
check_limits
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
    reason="$(get_end_reason)"
  done
else
  reason='the watcher did not start, so no session was opened'
fi
