#!/usr/bin/env bats
# host-check-start.bats — the check after a host update starts only from its installed place, with its two folders and its
# profile judged good, its refusal of every call in place, its profile signed in and its lock free.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "a start is refused, and no session opens, unless the installed check finds its place, the host and an empty folder" {
  local row act said noted=""
  while IFS='|' read -r row act said; do
    set_home "${row// /-}"
    set_switch
    set --
    case "${act}" in
      argument) set -- now ;;
      copy)
        mkdir -p "${ACCOUNT_HOME}/copy/hooks" "${ACCOUNT_HOME}/copy/scripts"
        cp -R "${CODE}" "${ACCOUNT_HOME}/copy/hooks/lib"
        cp -R "${ACCOUNT_HOME}/.glass-atrium/scripts/lib" "${ACCOUNT_HOME}/copy/scripts/lib"
        CODE="${ACCOUNT_HOME}/copy/hooks/lib"
        ;;
      host) mv "${ACCOUNT_HOME}/host" "${ACCOUNT_HOME}/elsewhere" ;;
      file) : >"${DATA}/host-check/.left" ;;
    esac
    assert_refused "${row}" "${said}" "$@" || return 1
  done <<'ROWS'
an argument|argument|it takes no argument
a copy elsewhere|copy|this is not the installed copy
no host|host|the host is not installed in a known place
a file in the folder|file|its folder is not empty
ROWS
}

@test "both places come from the account database, whatever the caller's variables say, and there are none without it" {
  local name want got
  want="$(id -P 2>/dev/null | cut -d: -f9)"
  want="${want:+${want}/.glass-atrium/data/queue-answer/host-check}"
  want="${want:+${want}$'\n'${want}-profile}"
  for name in PLAIN HOME GA_ROOT GA_DATA_ROOT CLAUDE_CONFIG_DIR; do
    got="$(env "${name}=${ACCOUNT_HOME}" /bin/bash -p -c 'source "$1" && get_check_places' _ "${GA}/hooks/lib/host-check-lib.sh")" || [ -z "${want}" ]
    [ "${got}" = "${want}" ] || { echo "${name}: another place"; return 1; }
  done
}

# print_places → both places as they stand, with all that is in them; one that is missing is told by the words of ls
print_places() { (cd "${DATA}" && ls -lnR host-check host-check-profile 2>&1 || true); }

# print_finding → all that the judge says, errors of its commands included
print_finding() { ask_library '! set_check_finding && printf "%s\n" "${CHECK_FINDING}"' 2>&1; }

@test "a place that is missing or not the check's alone is refused by its finding, stays as it is, and the host is not asked" {
  local row change finding noted before
  while IFS='|' read -r row change finding; do
    # only macOS lists access entries one by one
    [[ "${row}" != "an access entry"* || "$(uname)" == Darwin ]] || continue
    set_home "${row// /-}"
    set_switch
    (cd "${DATA}" && eval "${change}")
    before="$(print_places)"
    # by itself too, as other programs ask it
    [ "$(print_finding)" = "${finding}" ] || { echo "${row}: the judge says $(print_finding)"; return 1; }
    noted=not-set-up
    # the count is not written through a link
    [ "${row}" != "a link further up" ] || noted=""
    for _ in 1 2; do assert_refused "${row}" "${finding}. To go on: glass-atrium queue-answer check-setup" || return 1; done
    [ "$(print_places)" = "${before}" ] || { echo "${row}: a place was changed"; return 1; }
    [ "${row}" != "a profile that cannot be read" ] || chmod 700 "${PROFILE}"
  done <<'ROWS'
no folder|rmdir host-check|its folder is missing
no profile|mv host-check-profile aside|its profile is missing
a link in place of the folder|mv host-check aside; ln -s aside host-check|a link stands on the way to its folder
a link in place of the profile|mv host-check-profile aside; ln -s aside host-check-profile|a link stands on the way to its profile
a link further up|mv ../../data ../../aside; ln -s aside ../../data|a link stands on the way to its folder
its group can write further up|chmod g+w .|others may write to a folder on the way to its folder
others can write further up|chmod o+w ..|others may write to a folder on the way to its folder
an access entry that lets others write further up|chmod +a "everyone allow list,add_file" .|an access entry lets another account write to a folder on the way to its folder
a file in place of the profile|mv host-check-profile aside; : >host-check-profile|its profile is not a folder
its group can look into the folder|chmod g+r host-check|others have a right to its folder
others can pass through the profile|chmod o+x host-check-profile|others have a right to its profile
an access entry for everybody|chmod +a "everyone allow list" host-check-profile|an access entry lets another account into its profile
a profile that cannot be read|chmod 000 host-check-profile|its folder and its profile cannot be judged
something is linked into it|ln -s ../switch host-check-profile/plain|something is linked into its profile
settings|: >host-check-profile/settings.json|its profile holds settings.json
settings of this computer alone|: >host-check-profile/settings.local.json|its profile holds settings.local.json
settings of an organization|: >host-check-profile/remote-settings.json|its profile holds remote-settings.json
hooks|mkdir host-check-profile/hooks|its profile holds hooks
plugins|mkdir host-check-profile/plugins|its profile holds plugins
agents|mkdir host-check-profile/agents|its profile holds agents
skills|mkdir host-check-profile/skills|its profile holds skills
commands|mkdir host-check-profile/commands|its profile holds commands
rules|mkdir host-check-profile/rules|its profile holds rules
output styles|mkdir host-check-profile/output-styles|its profile holds output-styles
instructions|: >host-check-profile/CLAUDE.md|its profile holds CLAUDE.md
instructions of this computer alone|: >host-check-profile/CLAUDE.local.md|its profile holds CLAUDE.local.md
instructions for any agent|: >host-check-profile/AGENTS.md|its profile holds AGENTS.md
a session in another folder|mkdir host-check-profile/projects/-Users-owner-work|its profile holds sessions of another folder
sessions of its folder kept elsewhere|mv host-check-profile/projects/* aside; ln -s ../../aside "host-check-profile/projects/${OWN}"|something is linked into its profile
a memory kept elsewhere|mkdir aside; ln -s ../../../aside "host-check-profile/projects/${OWN}/memory"|something is linked into its profile
a memory of its folder|mkdir "host-check-profile/projects/${OWN}/memory"; : >"host-check-profile/projects/${OWN}/memory/MEMORY.md"|its profile holds a memory of earlier sessions
ROWS
}

@test "a place of another account is refused" {
  # the folder for system programs is the root account's on every system
  perl -pi -e 's{^CHECK_HOME=.*}{CHECK_HOME=/usr}' "${CODE}/host-check-lib.sh"
  [ "$(print_finding)" = "its folder, or one on the way to it, belongs to another account" ] || { print_finding; return 1; }
}

@test "a profile that goes bad after the start was judged meets no further question and no session" {
  local row held said last want status
  while IFS='|' read -r row held said last want; do
    set_home "${row// /-}"
    # holds the check at the question that reads this file
    rm "${ACCOUNT_HOME}/${held}" && mkfifo "${ACCOUNT_HOME}/${held}"
    start_check quits
    wait_for 20 grep -qs "^${last} " "${ACCOUNT_HOME}/asked" || { echo "${row}: not asked"; cat "${ACCOUNT_HOME}/out"; return 1; }
    mkdir "${PROFILE}/hooks"
    printf '%s\n' "${said}" >"${ACCOUNT_HOME}/${held}"
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq "${want}" ] && [[ "$(tail -n 1 "${ACCOUNT_HOME}/asked")" == "${last} "* ]] && [ ! -e "${ACCOUNT_HOME}/started" ] || {
      echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out"), asked $(<"${ACCOUNT_HOME}/asked")"
      return 1
    }
  done <<'ROWS'
before the question about the sign-in|version|2.1.355 (Claude Code)|--version|3
before the session|signed-in|0|auth status|2
ROWS
}

@test "a profile with the host's own files is accepted, and its state file is not opened" {
  local status
  mkdir "${PROFILE}/debug" "${PROFILE}/backups"
  ln -s nowhere "${PROFILE}/debug/latest"
  : >"${PROFILE}/.claude.json"
  chmod 000 "${PROFILE}/.claude.json"
  if [ "$(uname)" = Darwin ]; then
    # one that leaves the test's own cleaning its right to delete
    chmod +a "everyone deny chown" "${PROFILE}"
    chmod +a "$(id -un) allow list" "${PROFILE}"
    # further up others may read and pass, as in an ordinary home
    chmod +a "everyone allow list,search,readattr,readextattr,readsecurity" "${DATA}"
  fi
  start_check quits
  wait_for_check
  [ "${status}" -eq 2 ] && is_reported 'without a result' 'the session ended by itself' || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

@test "the host is neither asked nor started unless the settings file and its hook are there themselves and refuse a sample call" {
  local row change noted=""
  while IFS='|' read -r row change; do
    set_home "${row// /-}"
    (cd "${CODE}" && eval "${change}")
    # so that the files are the ones it is switched on with, and only the refusal is in question
    set_switch
    assert_refused "${row}" 'its refusal of every call is not in place' || return 1
  done <<'ROWS'
the settings are a link|mv host-check-settings.json ../aside; ln -s ../aside host-check-settings.json
the hook is a link|mv host-check-gate.sh ../aside; ln -s ../aside host-check-gate.sh
the hook lets a call go|printf 'cat >/dev/null\nexit 0\n' >host-check-gate.sh
the hook fails without a refusal|printf 'exit 1\n' >host-check-gate.sh
the settings name no hook|printf '{}\n' >host-check-settings.json
the hook is for one tool alone|perl -0pi -e 's/("PreToolUse": \[\s*\{)/$1 "matcher": "Bash",/' host-check-settings.json
all hooks are switched off|perl -pi -e 's/^\{/{ "disableAllHooks": true,/' host-check-settings.json
the settings name a hook that is not there|perl -pi -e 's/host-check-gate/host-check-gone/' host-check-settings.json
ROWS
}

@test "only a profile the host calls signed in by its exit status opens a session, and the host is asked once a day" {
  local row said words when state day status
  day="$(date +%F)"
  while IFS='|' read -r row said state words when; do
    set_home "${row// /-}"
    printf '%s\n' "${said}" >"${ACCOUNT_HOME}/signed-in"
    [ "${said}" != hangs ] || perl -pi -e 's{^(readonly CHECK_ANSWER_S=).*}{${1}4}' "${CODE}/host-check-lib.sh"
    for when in "" "${when}"; do
      start_check quits
      wait_for_check || { echo "${row}"; return 1; }
      [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: ${words}${when}. To go on: glass-atrium queue-answer check-setup" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
      [ "$(<"${DATA}/host-check-starts")" = "setup ${day} ${state}" ] || { echo "${row}: the count is $(<"${DATA}/host-check-starts")"; return 1; }
      [ "$(grep -c '^auth status ' "${ACCOUNT_HOME}/asked")" -eq 1 ] || { echo "${row}: asked again"; return 1; }
    done
    [ ! -e "${ACCOUNT_HOME}/started" ] && is_run_gone && is_nothing_living || { echo "${row}: something was started or lives on"; return 1; }
  done <<'ROWS'
not signed in|1|not-signed-in|its profile is not signed in|, as the host said earlier today
another status|2|not-known|the host does not say whether its profile is signed in|, asked earlier today
the host is killed|killed|not-known|the host does not say whether its profile is signed in|, asked earlier today
the host does not end|hangs|not-known|the host does not say whether its profile is signed in|, asked earlier today
ROWS
}

@test "while another program holds the check's lock nothing is asked or started, and the lock ends with that program" {
  local holder status noted=""
  set_switch
  /bin/bash -p -c 'source "$1" && set_lock && : >"$2" && exec /bin/sleep 300' _ "${CODE}/host-check-lib.sh" "${ACCOUNT_HOME}/locked" 3>&- &
  holder=$!
  # ended by the teardown should this test fail, as it holds the suite's output open
  mkdir "${BATS_TEST_TMPDIR}/holder"
  printf '%s\n' "${holder}" >"${BATS_TEST_TMPDIR}/holder/pids"
  wait_for 20 test -e "${ACCOUNT_HOME}/locked"
  assert_refused "a held lock" 'another run of it, or its set-up, is under way' || return 1
  run ask_library get_sign_in
  [ "${output}" = not-known ] && [ ! -e "${ACCOUNT_HOME}/asked" ] || { echo "asked without the lock: ${output}"; return 1; }
  # as another program calls the library, from a person's shell
  [ ! -e "${ACCOUNT_HOME}/callers/loaded" ] || { echo "the lock was taken with code of the caller"; return 1; }
  kill -KILL "${holder}"
  wait "${holder}" 2>/dev/null || true
  start_check quits
  wait_for_check
  [ "${status}" -eq 2 ] || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

@test "the terminal type of a person reaches the host as a plain name alone" {
  local row type want got
  while IFS='|' read -r row type want; do
    got="$(ask_library 'CHECK_TERMINAL="$1" && set_host && printf "%s\n" "${CHECK_HOST[@]}"' "${type}" | grep '^TERM=')"
    [ "${got}" = "TERM=${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
a plain name|screen.xterm-256color|screen.xterm-256color
none||xterm-256color
a path|/tmp/xterm|xterm-256color
an option|-xterm|xterm-256color
another variable behind it|xterm NODE_OPTIONS=x|xterm-256color
ROWS
}

@test "a second start is refused while a run is under way, and leaves that run alone" {
  start_check idle
  wait_for 20 test -e "${ACCOUNT_HOME}/started" || { cat "${ACCOUNT_HOME}/out"; return 1; }
  run /bin/bash -p "${CODE}/host-check.sh" 3>&-
  [ "${status}" -eq 3 ] && [ "${output}" = "host check not started: another run of it, or its set-up, is under way" ] || { echo "${status}: ${output}"; return 1; }
  kill -0 "${starter}" && [ -e "${RUN}/watcher" ] && [ -n "$(print_living)" ] || { echo "the first run was hit"; return 1; }
  kill -TERM "${starter}"
  wait_for_check
  is_run_gone || { echo "the first run did not end"; return 1; }
}

is_gone() { ! kill -0 "$1" 2>/dev/null; }

@test "a program the check bounds ends at its limit, or soon after when its guard is killed, under a caller that ignores and blocks the alarm" {
  local row want bounded program guard status
  perl -pi -e 's{^(readonly CHECK_ANSWER_S=).*}{${1}2}' "${CODE}/host-check-lib.sh"
  while IFS='|' read -r row want; do
    # shellcheck disable=SC2016  # for the programs started here
    run_deaf /bin/bash -p -c 'source "$0"; run_bounded /bin/bash -p -c "$1" "$2"' "${CODE}/host-check-lib.sh" 'echo "$$" >"$0"; exec sleep 60' "${ACCOUNT_HOME}/program" 3>&- &
    bounded=$!
    wait_for 10 test -s "${ACCOUNT_HOME}/program" || { echo "${row}: nothing was started"; return 1; }
    program="$(<"${ACCOUNT_HOME}/program")"
    printf '%s\n' "${program}" >>"${ACCOUNT_HOME}/pids"
    if [ "${want}" -eq 137 ]; then
      guard="$(ps -o ppid= -p "${program}")"
      kill -KILL "${guard//[[:space:]]/}"
    fi
    # without its guard the program has an alarm of its own, five seconds after the limit
    wait_for 20 is_gone "${program}" || { echo "${row}: it lives on"; return 1; }
    status=0
    wait "${bounded}" || status=$?
    [ "${status}" -eq "${want}" ] || { echo "${row}: exit ${status}"; return 1; }
    rm "${ACCOUNT_HOME}/program"
  done <<'ROWS'
the limit is reached|124
the guard is killed|137
ROWS
}
