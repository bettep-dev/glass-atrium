#!/usr/bin/env bats
# host-check.bats — the check after a host update opens its session in a pseudo-terminal nobody types at, and whatever
# stops it, nothing of the run lives on.
#
# Hermetic: every test runs a copy of the check in a scratch home, with short times and the one known place of the host
# taken by a stand-in (lib/host-stand-in.py). No real host is started; the copy refuses any other home by itself.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

setup() {
  set_home first
}

teardown() {
  local pids
  for pids in "${BATS_TEST_TMPDIR}"/*/pids; do
    [ ! -e "${pids}" ] || while read -r pid; do kill -KILL "${pid}" 2>/dev/null || true; done <"${pids}"
  done
}

# set_home <name> [seconds until the end] [the watcher's limit] → a fresh home with the installed copy and the stand-in
set_home() {
  local lib
  ACCOUNT_HOME="$(cd -P -- "${BATS_TEST_TMPDIR}" && pwd -P)/$1"
  CODE="${ACCOUNT_HOME}/.glass-atrium/hooks/lib"
  DATA="${ACCOUNT_HOME}/.glass-atrium/data/queue-answer"
  RUN="${DATA}/host-check-run"
  mkdir -p "${CODE}" "${ACCOUNT_HOME}/.glass-atrium/scripts/lib" "${ACCOUNT_HOME}/.glass-atrium/data"
  cp "${GA}"/hooks/lib/{host-check*,permission-answer.sh} "${CODE}/"
  cp "${GA}/scripts/lib/path-guard.sh" "${ACCOUNT_HOME}/.glass-atrium/scripts/lib/"
  cp "${BATS_TEST_DIRNAME}/lib/host-stand-in.py" "${ACCOUNT_HOME}/host"
  chmod 755 "${ACCOUNT_HOME}/host"
  : >"${ACCOUNT_HOME}/pids"
  printf '{}\n' >"${CODE}/host-check-settings.json"
  lib="${CODE}/host-check-lib.sh"
  A="${ACCOUNT_HOME}" R="${2:-60}" L="${3:-90}" perl -pi -e '
    s{^CHECK_HOME=.*}{CHECK_HOME="$ENV{A}"}; s{^readonly CHECK_HOSTS=.*}{readonly CHECK_HOSTS=("$ENV{A}/host")};
    s{^(readonly CHECK_RUN_S=).*}{$1$ENV{R}}; s{^(readonly CHECK_LIMIT_S=).*}{$1$ENV{L}}' "${lib}"
  [ "$(grep -cFx -e "CHECK_HOME=\"${ACCOUNT_HOME}\"" -e "readonly CHECK_HOSTS=(\"${ACCOUNT_HOME}/host\")" \
    -e "readonly CHECK_RUN_S=${2:-60}" -e "readonly CHECK_LIMIT_S=${3:-90}" "${lib}")" -eq 4 ] || {
    echo "the copy still names a real place or time"
    return 1
  }
}

# start_check <mode of the stand-in> → the check in the background, its number in `starter`
start_check() {
  printf '%s\n' "$1" >"${ACCOUNT_HOME}/mode"
  /bin/bash -p "${CODE}/host-check.sh" >"${ACCOUNT_HOME}/out" 2>&1 3>&- &
  starter=$!
}

# wait_for <seconds> <command>... → until the command succeeds
wait_for() {
  local tries=$(($1 * 5))
  shift
  until "$@"; do
    tries=$((tries - 1))
    [ "${tries}" -gt 0 ] || return 1
    sleep 0.2
  done
}

is_run_gone() { [ ! -e "${RUN}" ]; }

is_check_gone() { ! kill -0 "${starter}" 2>/dev/null; }

# wait_for_check → its exit code in `status`; one that never ends fails here instead of holding the suite
wait_for_check() {
  wait_for 45 is_check_gone || {
    kill -KILL "${starter}"
    echo "the check did not end"
    return 1
  }
  status=0
  wait "${starter}" || status=$?
}

# print_living → the numbers of the stand-in's processes that still live; the terminal tool is one of them
print_living() {
  local pid
  while read -r pid; do
    ! kill -0 "${pid}" 2>/dev/null || printf '%s ' "${pid}"
  done <"${ACCOUNT_HOME}/pids"
}

is_nothing_living() { [ -z "$(print_living)" ]; }

@test "the session gets its folder, a size, its own settings and options and a cleared environment, and no key" {
  local started args names
  set_home session 8
  started="${ACCOUNT_HOME}/started"
  start_check idle
  wait_for 20 test -e "${started}" || { cat "${ACCOUNT_HOME}/out"; return 1; }
  # the terminal echoes a key that comes before the host has set its own input mode
  ! grep -F '^D' "${RUN}/screen" || { echo "an end-of-file key was sent"; return 1; }
  wait_for_check
  args="$(jq -r '.args[:1] + .args[2:-1] | join(" ")' "${started}")"
  [ "${args}" = "--session-id --settings ${CODE}/host-check-settings.json --setting-sources local --strict-mcp-config --tools Bash,Write,Edit --permission-mode manual --model sonnet --" ] || { echo "options: ${args}"; return 1; }
  jq -e '.args[1] | test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")' "${started}" >/dev/null || { echo "no session id of its own"; return 1; }
  [ "$(jq -c '[.size, .folder, .open]' "${started}")" = "[[120,40],\"${DATA}/host-check\",[]]" ] || { jq -c '[.size, .folder, .open]' "${started}"; return 1; }
  names="$(jq -r '.names - ["__CF_USER_TEXT_ENCODING", "LC_CTYPE"] | join(" ")' "${started}")"
  [ "${names}" = "HOME LANG LOGNAME PATH SHELL TERM TMPDIR USER" ] || { echo "other variables than the listed ones"; return 1; }
  [ ! -e "${ACCOUNT_HOME}/typed" ] || { echo "a key arrived"; return 1; }
}

@test "whatever stops the check, no process of the run lives on, no key was sent and the run's folder is gone" {
  local row name mode run_s limit_s act said status
  while IFS='|' read -r row mode run_s limit_s act said; do
    name="${row// /-}"
    set_home "${name}" "${run_s}" "${limit_s}"
    start_check "${mode}"
    if [ "${mode}" = stubborn ]; then
      wait_for 20 test -e "${ACCOUNT_HOME}/orphaned" || { echo "${row}: no session"; cat "${ACCOUNT_HOME}/out"; return 1; }
    fi
    case "${act}" in
      nothing) ;;
      watcher) kill -KILL "$(<"${RUN}/watcher")" ;;
      folder) mv "${RUN}" "${BATS_TEST_TMPDIR}/${name}-moved" ;;
      group) kill -KILL -- "-${starter}" ;;
      *) kill -s "${act}" "${starter}" ;;
    esac
    wait_for_check || { echo "${row}"; return 1; }
    wait_for 20 is_run_gone || { echo "${row}: the run's folder stays"; return 1; }
    wait_for 12 is_nothing_living || { echo "${row}: living $(print_living)"; return 1; }
    [ "$(wc -l <"${ACCOUNT_HOME}/pids")" -ge 2 ] || { echo "${row}: no session was opened"; return 1; }
    [ ! -e "${ACCOUNT_HOME}/typed" ] || { echo "${row}: a key arrived"; return 1; }
    case "${said}" in
      killed) [ "${status}" -eq 137 ] ;;
      anything) ;;
      *) [ "${status}" -eq 2 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check without a result: ${said}" ] ;;
    esac || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
  done <<'ROWS'
the time is over|stubborn|6|60|nothing|the time was over
the session ends|quits|60|90|nothing|the session ended by itself
a trust prompt|trust|60|90|nothing|a trust or sign-in prompt appeared, and nobody answered it
a sign-in prompt|sign-in|60|90|nothing|a trust or sign-in prompt appeared, and nobody answered it
the check is told to stop|stubborn|60|90|TERM|it was stopped by an error or a signal
the check is killed|stubborn|60|90|KILL|killed
its whole group is killed|stubborn|60|90|group|killed
the check hangs until the limit|stubborn|60|8|STOP|killed
the watcher is killed|stubborn|60|90|watcher|the watcher was gone
the folder of the run is taken away|stubborn|60|90|folder|anything
ROWS
}

@test "a start is refused, and no session opens, unless the installed check finds its place, its files and an empty folder" {
  local row act said status
  while IFS='|' read -r row act said; do
    set_home "${row// /-}"
    mkdir -p "${DATA}"
    set --
    case "${act}" in
      argument) set -- now ;;
      copy)
        mkdir -p "${ACCOUNT_HOME}/copy/hooks" "${ACCOUNT_HOME}/copy/scripts"
        cp -R "${CODE}" "${ACCOUNT_HOME}/copy/hooks/lib"
        cp -R "${ACCOUNT_HOME}/.glass-atrium/scripts/lib" "${ACCOUNT_HOME}/copy/scripts/lib"
        CODE="${ACCOUNT_HOME}/copy/hooks/lib"
        ;;
      settings) mv "${CODE}/host-check-settings.json" "${ACCOUNT_HOME}/" ;;
      host) mv "${ACCOUNT_HOME}/host" "${ACCOUNT_HOME}/elsewhere" ;;
      link) mv "${DATA}" "${ACCOUNT_HOME}/real" && ln -s "${ACCOUNT_HOME}/real" "${DATA}" ;;
      file) mkdir "${DATA}/host-check" && : >"${DATA}/host-check/.left" ;;
    esac
    printf 'quits\n' >"${ACCOUNT_HOME}/mode"
    status=0
    /bin/bash -p "${CODE}/host-check.sh" "$@" >"${ACCOUNT_HOME}/out" 2>&1 3>&- || status=$?
    [ "${status}" -eq 3 ] && grep -qF "host check not started: ${said}" "${ACCOUNT_HOME}/out" || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
    [ ! -s "${ACCOUNT_HOME}/pids" ] && [ ! -e "${RUN}" ] || { echo "${row}: something was started"; return 1; }
  done <<'ROWS'
an argument|argument|it takes no argument
a copy elsewhere|copy|this is not the installed copy
no settings file|settings|its settings file is missing
no host|host|the host is not installed in a known place
a link on the way|link|a link stands on the way to its folder
a file in the folder|file|its folder is not empty
ROWS
}

@test "a second start is refused while a run is under way, and leaves that run alone" {
  start_check idle
  wait_for 20 test -e "${ACCOUNT_HOME}/started" || { cat "${ACCOUNT_HOME}/out"; return 1; }
  run /bin/bash -p "${CODE}/host-check.sh" 3>&-
  [ "${status}" -eq 3 ] && [ "${output}" = "host check not started: another run is under way" ] || { echo "${status}: ${output}"; return 1; }
  kill -0 "${starter}" && [ -e "${RUN}/watcher" ] && [ -n "$(print_living)" ] || { echo "the first run was hit"; return 1; }
  kill -TERM "${starter}"
  wait_for_check
  is_run_gone || { echo "the first run did not end"; return 1; }
}

@test "a start ends what a dead run left alive, and never a stranger that got a listed number" {
  local listed member leader stranger line
  mkdir -p "${RUN}"
  /usr/bin/perl -e 'setpgrp(0, 0); exec "/bin/sleep", "300"' 3>&- &
  listed=$!
  # its leader ends at once, so only the group it stands in ties it to the run
  /usr/bin/perl -e 'setpgrp(0, 0); if (my $child = fork) { print $child; exit } exec "/bin/sleep", "300"' >"${ACCOUNT_HOME}/member" 3>&- &
  leader=$!
  wait "${leader}"
  member="$(<"${ACCOUNT_HOME}/member")"
  /usr/bin/perl -e 'setpgrp(0, 0); exec "/bin/sleep", "300"' 3>&- &
  stranger=$!
  printf '%s\n' "${listed}" "${member}" "${stranger}" >>"${ACCOUNT_HOME}/pids"
  wait_for 5 kill -0 "${member}" || { echo "no process stands in the dead leader's group"; return 1; }
  sleep 1
  line="$(source "${CODE}/host-check-lib.sh" && get_table | awk -v pid="${listed}" '$1 == pid { print $1, $3, $5 }')"
  printf '%s\n' "${line}" "${leader} ${leader} its-start" "${stranger} ${stranger} another-start" >"${RUN}/roots"
  start_check quits
  wait_for_check
  [ "$(<"${ACCOUNT_HOME}/out")" = "host check without a result: the session ended by itself" ] || { cat "${ACCOUNT_HOME}/out"; return 1; }
  ! kill -0 "${listed}" 2>/dev/null || { echo "the listed process lives"; return 1; }
  ! kill -0 "${member}" 2>/dev/null || { echo "the process in the dead leader's group lives"; return 1; }
  kill -0 "${stranger}" || { echo "a stranger was ended"; return 1; }
}

@test "the two times leave the last signals room within the five minutes" {
  local times
  # the installed values, not the short ones of the copy; a look for each of the eight signals, half a second long
  times="$(source "${GA}/hooks/lib/host-check-lib.sh" && printf '%s %s' "${CHECK_RUN_S}" "${CHECK_LIMIT_S}")"
  [ "${times% *}" -lt "${times#* }" ] && [ "$((${times#* } + 12))" -le 300 ] || { echo "end at ${times% *} s, limit at ${times#* } s"; return 1; }
}

@test "without a watcher no session opens" {
  printf '#!/bin/bash\n' >"${CODE}/host-check-watch.sh"
  start_check idle
  wait_for_check
  [ "$(<"${ACCOUNT_HOME}/out")" = "host check without a result: the watcher did not start, so no session was opened" ] || { cat "${ACCOUNT_HOME}/out"; return 1; }
  [ ! -s "${ACCOUNT_HOME}/pids" ] && is_run_gone || { echo "a session was opened"; return 1; }
}
