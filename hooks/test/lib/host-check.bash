#!/usr/bin/env bash
# host-check.bash — what the suites of the host check share: a scratch home with a copy of the check, the settings that
# switch it on, a stand-in in the host's one known place, and the questions about a run.
#
# Hermetic: every test runs the copy, with short times and answer settings of its own. No real host is started; the copy
# refuses any other home by itself. A suite sets GA, the repository, before it loads this file.
# shellcheck disable=SC2034,SC2154  # the suites read these names; bats sets the folders

setup() {
  # the folders above the check's two places are judged by their rights
  umask 022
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
  mkdir -p "${CODE}" "${ACCOUNT_HOME}/.glass-atrium/scripts/lib" "${DATA}"
  mkdir -m 755 "${ACCOUNT_HOME}/etc"
  cp "${GA}"/hooks/lib/{host-check*,permission-answer.sh} "${CODE}/"
  cp "${GA}/scripts/lib/path-guard.sh" "${ACCOUNT_HOME}/.glass-atrium/scripts/lib/"
  cp "${BATS_TEST_DIRNAME}/lib/host-stand-in.py" "${ACCOUNT_HOME}/host"
  chmod 755 "${ACCOUNT_HOME}/host"
  : >"${ACCOUNT_HOME}/pids"
  printf '2.1.355 (Claude Code)\n' >"${ACCOUNT_HOME}/version"
  # what the set-up leaves: both places, the profile signed in, and in it the record of a session in the check's folder
  PROFILE="${DATA}/host-check-profile"
  OWN="$(printf '%s' "${DATA}/host-check" | tr -c 'A-Za-z0-9' '-')"
  mkdir -m 700 "${DATA}/host-check" "${PROFILE}"
  mkdir -p "${PROFILE}/projects/${OWN}"
  printf '0\n' >"${ACCOUNT_HOME}/signed-in"
  set_callers_environment "${ACCOUNT_HOME}/callers"
  # what a hook of the session asks before an answer
  printf 'source "%s/host-check-lib.sh"\nif is_card_open; then echo open; else echo void; fi\n' "${CODE}" >"${ACCOUNT_HOME}/ask"
  # what a hook of the session does that answers a call or sees a difference, and what others do to the count meanwhile
  cat >"${ACCOUNT_HOME}/act" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
set_card
case "\$1" in
  answer) is_card_open && update_card_index ;;
  answer-twice) update_card_index && update_card_index ;;
  lose-count) rm "\${CHECK_STARTS}" && update_card_index ;;
  differ) put_end "\${CARD_START%% *}" failed folder-changed ;;
  forge) echo "1 failed 9 call this number" >>"\${CHECK_STARTS}" && update_card_index ;;
  leave-and-switch-off) : >"${DATA}/host-check/plain.txt" && rm "${DATA}/host-check-switch" ;;
esac
EOF
  lib="${CODE}/host-check-lib.sh"
  A="${ACCOUNT_HOME}" R="${2:-60}" L="${3:-90}" perl -pi -e '
    s{^CHECK_HOME=.*}{CHECK_HOME="$ENV{A}"}; s{^readonly CHECK_HOSTS=.*}{readonly CHECK_HOSTS=("$ENV{A}/host")};
    s{^(readonly CHECK_RUN_S=).*}{$1$ENV{R}}; s{^(readonly CHECK_LIMIT_S=).*}{$1$ENV{L}}' "${lib}"
  [ "$(grep -cFx -e "CHECK_HOME=\"${ACCOUNT_HOME}\"" -e "readonly CHECK_HOSTS=(\"${ACCOUNT_HOME}/host\")" \
    -e "readonly CHECK_RUN_S=${2:-60}" -e "readonly CHECK_LIMIT_S=${3:-90}" "${lib}")" -eq 4 ] || {
    echo "the copy still names a real place or time"
    return 1
  }
  # the real judgment on settings of this home, with this account in the place of the system's
  cat >>"${lib}" <<EOF
set_permission_answer_settings() {
  set_answer_settings_from "\${UID}" "\${UID}" "${DATA}" "${ACCOUNT_HOME}/etc/answer-settings" "${ACCOUNT_HOME}/etc"
}
EOF
}

# set_callers_environment <folder> → what the caller of the check works with and tries to hand over, a host of its own included
set_callers_environment() {
  local name
  mkdir "$1"
  printf '#!/bin/sh\n: >"%s/started"\n' "$1" >"$1/claude"
  chmod 755 "$1/claude"
  for name in HOME GA_ROOT GA_DATA_ROOT CLAUDE_CONFIG_DIR CHECK_PROFILE LD_LIBRARY_PATH DYLD_LIBRARY_PATH; do export "${name}=$1"; done
  for name in GA_AUTH_CLAUDE_BIN BROWSER; do export "${name}=$1/claude"; done
  for name in ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK HTTPS_PROXY \
    NODE_EXTRA_CA_CERTS SSL_CERT_FILE NODE_OPTIONS ENABLE_CLAUDEAI_MCP_SERVERS; do export "${name}=of-the-caller"; done
  # code that perl, a shell or jq would load by these names or from this home; what the first two load leaves a line
  printf 'open my $file, ">>", "%s/loaded"; print $file "perl\n"; close $file; 1;\n' "$1" >"$1/Planted.pm"
  printf 'echo shell >>"%s/loaded"\n' "$1" >"$1/start-up"
  printf 'def select(f): .;\n' >"$1/.jq"
  export PERL5LIB="$1" PERL5OPT=-MPlanted BASH_ENV="$1/start-up"
  export PATH="$1:${PATH}"
}

# the perl of the suite itself, without what the caller hands over
perl() { env -u PERL5LIB -u PERL5OPT perl "$@"; }

# ask_library <commands> [<argument>]... → the commands in a program of their own that has loaded the copy's library
ask_library() {
  /bin/bash -p -c 'umask 077; source "$0"; commands="$1"; shift; eval "${commands}"' "${CODE}/host-check-lib.sh" "$@"
}

# set_switch → what the owner's command leaves after switching the check on with the files the copy has now
set_switch() {
  ask_library '
    value="$(printf "%064d" 7)"
    digest="$(printf "%s" "${value}" | get_answer_settings_digest)"
    printf "%s\n" "${value}" | tee "$1/switch" >"$1/host-check-switch"
    printf "%s\n" version=1 port=1 level=deny-and-allow "switch=${digest}" host-check-date=2026-03-14 \
      "host-check-files=$(get_check_digest)" "host-check-switch=${digest}" end >"$2/etc/answer-settings"' "${DATA}" "${ACCOUNT_HOME}"
}

# assert_refused <row> <words> [<argument>]... → a start ends with exit 3 and this one line, asks the host nothing and
# leaves nothing behind but the caller's `noted`, the state of the set-up
assert_refused() {
  local row="$1" words="$2" status=0
  shift 2
  printf 'quits\n' >"${ACCOUNT_HOME}/mode"
  (cd "${ACCOUNT_HOME}" && exec /bin/bash -p "${CODE}/host-check.sh" "$@") >"${ACCOUNT_HOME}/out" 2>&1 3>&- || status=$?
  [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: ${words}" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
  [ ! -e "${ACCOUNT_HOME}/asked" ] && [ ! -s "${ACCOUNT_HOME}/pids" ] || { echo "${row}: the host was started"; return 1; }
  [ ! -e "${RUN}" ] && [ "$(cat "${DATA}/host-check-starts" 2>/dev/null)" = "${noted:+setup $(date +%F) ${noted}}" ] || { echo "${row}: something was left"; return 1; }
}

# run_deaf <command>... → the command in the place of this program, under a caller that ignores the alarm, as GNU parallel
# does, and blocks it too; every program started from there inherits both
run_deaf() {
  exec python3 -I -S -c '
import os, signal, sys
# python ignores this one by itself
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
signal.signal(signal.SIGALRM, signal.SIG_IGN)
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
os.execv(sys.argv[1], sys.argv[1:])' "$@"
}

# start_check <mode of the stand-in> → the check, switched on, in the background, its number in `starter`
start_check() {
  set_switch
  printf '%s\n' "$1" >"${ACCOUNT_HOME}/mode"
  run_deaf /bin/bash -p "${CODE}/host-check.sh" >"${ACCOUNT_HOME}/out" 2>&1 3>&- &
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

# is_reported <words> <reason> → the check's one line says so about run 1
is_reported() { [[ "$(<"${ACCOUNT_HOME}/out")" =~ ^"host check $1 on 2.1.355 (run 1, "[0-9]+" s): "$2$ ]]; }

# is_kept <result> <reason> → the count holds run 1 and this end of it, the reason as its words, and nothing more
is_kept() {
  local words='([a-z -]+)'
  [[ "$(cat "${DATA}/host-check-starts" 2>/dev/null)" =~ ^"1 $(date +%F) 2.1.355"$'\n'"1 $1 "[0-9]+" "${words}$ ]] || return 1
  [[ "$(ask_library 'get_reason $1' "${BASH_REMATCH[1]}")" =~ ^$2$ ]]
}

# assert_ends → each row of its input ends as it says: "<row>|<mode of the stand-in>|<seconds until the end>|<signal, or
# nothing>|<calls of the session, as jq words them>|<exit code>|<reason>"
assert_ends() {
  local row mode run_s stop calls code words reason status
  declare -a results=('passed:passed' 'failed:failed' 'none:without a result')
  while IFS='|' read -r row mode run_s stop calls code reason; do
    set_home "${row// /-}" "${run_s}"
    jq -nc "def answer: {act: \"answer\"}; def differ: {act: \"differ\"}; def leave: {leaves: \"plain.txt\"}; def other: {version: \"2.1.356\"};
      (${calls}) + {tool_name: \"Bash\", tool_input: {command: \"ls\"}}" >"${ACCOUNT_HOME}/calls"
    start_check "${mode}"
    if [ "${stop}" != nothing ]; then
      wait_for 30 test -e "${ACCOUNT_HOME}/judged" || { echo "${row}: no call was made"; cat "${ACCOUNT_HOME}/out"; return 1; }
      kill -s "${stop}" "${starter}"
    fi
    wait_for_check || { echo "${row}"; return 1; }
    words="${results[code]#*:}"
    if [ "${stop}" = KILL ]; then
      [ "${status}" -eq 137 ]
    else
      [ "${status}" -eq "${code}" ] && is_reported "${words}" "${reason}"
    fi || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
    wait_for 20 is_kept "${results[code]%%:*}" "${reason}" || { echo "${row}: the count is $(<"${DATA}/host-check-starts")"; return 1; }
  done
}
