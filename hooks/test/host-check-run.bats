#!/usr/bin/env bats
# host-check-run.bats — the check after a host update opens its session in a pseudo-terminal nobody types at, and whatever
# stops it, nothing of the run lives on.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "the session gets its folder, the check's profile, a size, its own settings and options and a cleared environment, and no key" {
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
  [ "${names}" = "CLAUDE_CONFIG_DIR DISABLE_AUTOUPDATER ENABLE_CLAUDEAI_MCP_SERVERS HOME LANG LOGNAME PATH SHELL TERM TMPDIR USER" ] || { echo "other variables than the listed ones"; return 1; }
  [ "$(jq -c .switches "${started}")" = '["1","false"]' ] || { echo "its updater or the account's connectors are on"; return 1; }
  [ "$(jq -r .profile "${started}")" = "${PROFILE}" ] || { echo "the host ran in another profile"; return 1; }
  [ "$(<"${ACCOUNT_HOME}/asked")" = "--version ${PROFILE} ${DATA}/host-check"$'\n'"auth status ${PROFILE} ${DATA}/host-check" ] || { echo "asked: $(<"${ACCOUNT_HOME}/asked")"; return 1; }
  [ ! -e "${ACCOUNT_HOME}/callers/started" ] || { echo "the caller's host was started"; return 1; }
  [ ! -e "${ACCOUNT_HOME}/typed" ] || { echo "a key arrived"; return 1; }
  [ ! -e "${ACCOUNT_HOME}/callers/loaded" ] || { echo "code of the caller was loaded by: $(sort -u "${ACCOUNT_HOME}/callers/loaded")"; return 1; }
}

@test "whatever stops the check, no process of the run lives on, no key was sent, the run's folder is gone and its end is kept" {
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
      killed) [ "${status}" -eq 137 ] && said='the check was stopped before it could report' ;;
      anything) said='[a-z ]+' ;;
      *) [ "${status}" -eq 2 ] && is_reported 'without a result' "${said}" ;;
    esac || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
    wait_for 5 is_kept none "${said}" || { echo "${row}: the count is $(<"${DATA}/host-check-starts")"; return 1; }
  done <<'ROWS'
the time is over|stubborn|6|60|nothing|the time was over
the session ends|quits|60|90|nothing|the session ended by itself
a trust prompt|trust|60|90|nothing|a trust or sign-in prompt appeared, and nobody answered it. To go on: glass-atrium queue-answer check-setup
a sign-in prompt|sign-in|60|90|nothing|a trust or sign-in prompt appeared, and nobody answered it. To go on: glass-atrium queue-answer check-setup
the check is told to stop|stubborn|60|90|TERM|it was stopped by an error or a signal
the check is killed|stubborn|60|90|KILL|killed
its whole group is killed|stubborn|60|90|group|killed
the check hangs until the limit|stubborn|60|8|STOP|killed
the watcher is killed|stubborn|60|90|watcher|the watcher was gone
the folder of the run is taken away|stubborn|60|90|folder|anything
ROWS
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
  line="$(ask_library get_table | awk -v pid="${listed}" '$1 == pid { print $1, $3, $5 }')"
  printf '%s\n' "${line}" "${leader} ${leader} its-start" "${stranger} ${stranger} another-start" >"${RUN}/roots"
  start_check quits
  wait_for_check
  is_reported 'without a result' 'the session ended by itself' || { cat "${ACCOUNT_HOME}/out"; return 1; }
  ! kill -0 "${listed}" 2>/dev/null || { echo "the listed process lives"; return 1; }
  ! kill -0 "${member}" 2>/dev/null || { echo "the process in the dead leader's group lives"; return 1; }
  kill -0 "${stranger}" || { echo "a stranger was ended"; return 1; }
}

@test "the two times leave the last signals room within the five minutes" {
  local times
  # the installed values, not the short ones of the copy; a look for each of the eight signals, half a second long
  times="$(CODE="${GA}/hooks/lib" ask_library 'printf "%s %s" "${CHECK_RUN_S}" "${CHECK_LIMIT_S}"')"
  [ "${times% *}" -lt "${times#* }" ] && [ "$((${times#* } + 12))" -le 300 ] || { echo "end at ${times% *} s, limit at ${times#* } s"; return 1; }
}

@test "without a watcher no session opens" {
  printf '#!/bin/bash\n' >"${CODE}/host-check-watch.sh"
  start_check idle
  wait_for_check
  is_reported 'without a result' 'the watcher did not start, so no session was opened' || { cat "${ACCOUNT_HOME}/out"; return 1; }
  [ ! -s "${ACCOUNT_HOME}/pids" ] && is_run_gone || { echo "a session was opened"; return 1; }
  # so a start is counted before anything opens, and one that comes to nothing counts too
  is_kept none 'the watcher did not start, so no session was opened' || { echo "the count is $(<"${DATA}/host-check-starts")"; return 1; }
}
