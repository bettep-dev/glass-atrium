#!/usr/bin/env bats
# host-check.bats — the check after a host update opens its session in a pseudo-terminal nobody types at, and whatever
# stops it, nothing of the run lives on. Every start is counted with its end, a difference outranks every other end, every
# call of the session is refused, the version comes from the waiting call's own entry, a hook may answer only while the
# run card is good, and nothing starts unless the check is switched on with just the files it has, its two places are
# good and its profile is signed in.
#
# Hermetic: every test runs a copy of the check in a scratch home, with short times, answer settings of its own and the
# one known place of the host taken by a stand-in (lib/host-stand-in.py). No real host is started; the copy refuses any
# other home by itself.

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
  # what a hook of the session does that answers a call, without an answer, or sees a difference
  cat >"${ACCOUNT_HOME}/act" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
set_card
case "\$1" in
  answer) is_card_open && update_card_index ;;
  answer-twice) update_card_index && update_card_index ;;
  lose-count) rm "\${CHECK_STARTS}" && update_card_index ;;
  differ) put_end "\${CARD_START%% *}" failed "another input ran" ;;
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
  export PATH="$1:${PATH}"
}

# set_switch → what the owner's command leaves after switching the check on with the files the copy has now
set_switch() {
  (
    umask 077
    source "${CODE}/host-check-lib.sh"
    value="$(printf '%064d' 7)"
    digest="$(printf '%s' "${value}" | get_answer_settings_digest)"
    printf '%s\n' "${value}" | tee "${DATA}/switch" >"${DATA}/host-check-switch"
    printf '%s\n' version=1 port=1 level=deny-and-allow "switch=${digest}" host-check-date=2026-03-14 \
      "host-check-files=$(get_check_digest)" "host-check-switch=${digest}" end >"${ACCOUNT_HOME}/etc/answer-settings"
  )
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

# start_check <mode of the stand-in> → the check, switched on, in the background, its number in `starter`
start_check() {
  set_switch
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

is_ready_for_go() { [ "$(wc -l <"${ACCOUNT_HOME}/ready")" -eq 8 ]; }

is_nothing_living() { [ -z "$(print_living)" ]; }

# is_reported <words> <reason> → the check's one line says so about run 1
is_reported() { [[ "$(<"${ACCOUNT_HOME}/out")" =~ ^"host check $1 on 2.1.355 (run 1, "[0-9]+" s): "$2$ ]]; }

# is_kept <result> <reason> → the count holds run 1 and this end of it, and nothing more
is_kept() { [[ "$(<"${DATA}/host-check-starts")" =~ ^"1 $(date +%F) 2.1.355"$'\n'"1 $1 "[0-9]+" "$2$ ]]; }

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

@test "nothing starts unless answering stands at deny-and-allow, the check is switched on, and its files are the ones of that moment" {
  local row change said noted=""
  while IFS='|' read -r row change said; do
    set_home "${row// /-}"
    set_switch
    (cd "${ACCOUNT_HOME}" && eval "${change}")
    assert_refused "${row}" "${said}" || return 1
  done <<'ROWS'
no settings|rm etc/answer-settings|its switch is off
settings another account can write|chmod 666 etc/answer-settings|its switch is off
only Deny is switched on|perl -pi -e 's/^level=.*/level=deny/' etc/answer-settings|its switch is off
the check was never switched on|perl -ni -e 'print unless /^host-check-/' etc/answer-settings|its switch is off
answering is switched off|rm .glass-atrium/data/queue-answer/switch|its switch is off
the check is switched off|rm .glass-atrium/data/queue-answer/host-check-switch|its switch is off
the check's half is another one|printf '%064d\n' 8 >.glass-atrium/data/queue-answer/host-check-switch|its switch is off
switched on with other files|perl -pi -e 's/^(host-check-files=).*/$1 . 0 x 64/e' etc/answer-settings|a file of it changed after it was switched on
a file of it is gone|rm .glass-atrium/hooks/lib/host-check-settings.json|a file of it changed after it was switched on
ROWS
}

@test "a change in any file the check runs or loads keeps it from starting" {
  local file files=0 noted=""
  set_switch
  # the copy holds just what the check needs to run
  while read -r file; do
    cp -p "${file}" "${ACCOUNT_HOME}/kept"
    echo >>"${file}"
    assert_refused "${file##*/}" 'a file of it changed after it was switched on' || return 1
    mv "${ACCOUNT_HOME}/kept" "${file}"
    files=$((files + 1))
  done < <(find "${ACCOUNT_HOME}/.glass-atrium/hooks" "${ACCOUNT_HOME}/.glass-atrium/scripts" -type f)
  [ "${files}" -gt 0 ]
}

@test "a run under way ends without a result once the check is switched off or one of its files changes" {
  local row change reason status
  while IFS='|' read -r row change reason; do
    set_home "${row// /-}"
    start_check idle
    wait_for 20 test -e "${ACCOUNT_HOME}/started" || { echo "${row}: no session"; cat "${ACCOUNT_HOME}/out"; return 1; }
    (cd "${ACCOUNT_HOME}" && eval "${change}")
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq 2 ] && is_reported 'without a result' "${reason}" && is_kept none "${reason}" || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
    is_run_gone && is_nothing_living || { echo "${row}: something stays"; return 1; }
  done <<'ROWS'
the check is switched off|rm .glass-atrium/data/queue-answer/host-check-switch|its switch is off
only Deny stays switched on|perl -pi -e 's/^level=.*/level=deny/' etc/answer-settings|its switch is off
its hook changes|echo >>.glass-atrium/hooks/lib/host-check-gate.sh|a file of it changed after it was switched on
ROWS
}

@test "a check that is switched off between its start and its session opens none" {
  local status
  # holds the check at its question for the version
  rm "${ACCOUNT_HOME}/version" && mkfifo "${ACCOUNT_HOME}/version"
  start_check quits
  wait_for 20 test -e "${ACCOUNT_HOME}/asked" || { cat "${ACCOUNT_HOME}/out"; return 1; }
  rm "${DATA}/host-check-switch"
  printf '2.1.355 (Claude Code)\n' >"${ACCOUNT_HOME}/version"
  wait_for_check
  [ "${status}" -eq 2 ] && is_reported 'without a result' 'its switch is off' || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
  [ ! -s "${ACCOUNT_HOME}/pids" ] || { echo "a session was opened"; return 1; }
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
print_finding() { /bin/bash -p -c 'source "$1" && ! set_check_finding && printf "%s\n" "${CHECK_FINDING}"' _ "${CODE}/host-check-lib.sh" 2>&1; }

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
sessions of its folder kept elsewhere|mv host-check-profile/projects/* aside; ln -s ../../aside "host-check-profile/projects/${OWN}"|its profile holds sessions of another folder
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

@test "the state of the set-up holds the day it began, so that one report is enough until it changes" {
  local row count want got
  while IFS='|' read -r row count want; do
    printf '%s' "${count:+${count//, /$'\n'}$'\n'}" >"${DATA}/host-check-starts"
    got="$(source "${CODE}/host-check-lib.sh" && get_setup_state)" || got=none
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
never asked and never started||
the same on three days|setup 2026-01-02 not-signed-in, setup 2026-01-03 not-signed-in, setup 2026-01-05 not-signed-in|not-signed-in 2026-01-02 2026-01-05
another one since|setup 2026-01-02 not-signed-in, setup 2026-01-03 not-known|not-known 2026-01-03 2026-01-03
a start was counted since|setup 2026-01-02 not-signed-in, 1 2026-01-03 2.1.355, 1 none 9 over|signed-in 2026-01-03 2026-01-03
the same again after a start|setup 2026-01-02 not-signed-in, 1 2026-01-03 2.1.355, 1 none 9 over, setup 2026-01-04 not-signed-in|not-signed-in 2026-01-04 2026-01-04
the count cannot be read|setup 2026-01-02 not-signed-in, setup 2026-01-03|none
ROWS
}

@test "a start killed right after its count has opened no session and stays counted" {
  local status day
  day="$(date +%F)"
  perl -pi -e 's/^add_start$/add_start\nkill -KILL \$\$/' "${CODE}/host-check.sh"
  start_check quits
  wait_for_check
  [ "${status}" -eq 137 ] && [ "$(<"${DATA}/host-check-starts")" = "1 ${day} 2.1.355" ] || { echo "exit ${status}, the count is $(<"${DATA}/host-check-starts")"; return 1; }
  [ "$(tail -n 1 "${ACCOUNT_HOME}/asked")" = "auth status ${PROFILE} ${DATA}/host-check" ] && [ ! -e "${ACCOUNT_HOME}/started" ] || { echo "a session was opened, or the profile was not asked about"; return 1; }
  start_check quits
  wait_for_check
  [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: it was started today already" ] || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

@test "while another program holds the check's lock nothing is asked or started, and the lock ends with that program" {
  local holder status noted=""
  set_switch
  /bin/bash -p -c 'source "$1" && set_lock && : >"$2" && exec /bin/sleep 300' _ "${CODE}/host-check-lib.sh" "${ACCOUNT_HOME}/locked" 3>&- &
  holder=$!
  wait_for 20 test -e "${ACCOUNT_HOME}/locked"
  assert_refused "a held lock" 'another run of it, or its set-up, is under way' || {
    kill -KILL "${holder}"
    return 1
  }
  run /bin/bash -p -c 'source "$1" && get_sign_in' _ "${CODE}/host-check-lib.sh"
  [ "${output}" = not-known ] && [ ! -e "${ACCOUNT_HOME}/asked" ] || { echo "asked without the lock: ${output}"; return 1; }
  kill -KILL "${holder}"
  wait "${holder}" 2>/dev/null || true
  start_check quits
  wait_for_check
  [ "${status}" -eq 2 ] || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

@test "the terminal type of a person reaches the host as a plain name alone" {
  local row type want got
  while IFS='|' read -r row type want; do
    got="$(/bin/bash -p -c 'source "$1" && CHECK_TERMINAL="$2" && set_host && printf "%s\n" "${CHECK_HOST[@]}"' _ "${CODE}/host-check-lib.sh" "${type}" | grep '^TERM=')"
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
  is_reported 'without a result' 'the session ended by itself' || { cat "${ACCOUNT_HOME}/out"; return 1; }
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
  is_reported 'without a result' 'the watcher did not start, so no session was opened' || { cat "${ACCOUNT_HOME}/out"; return 1; }
  [ ! -s "${ACCOUNT_HOME}/pids" ] && is_run_gone || { echo "a session was opened"; return 1; }
  # so a start is counted before anything opens, and one that comes to nothing counts too
  is_kept none 'the watcher did not start, so no session was opened' || { echo "the count is $(<"${DATA}/host-check-starts")"; return 1; }
}

@test "every start is counted, and the count refuses a second one on a day, and on a host version a fourth or one after a difference" {
  local row count version said status before today
  today="$(date +%F)"
  while IFS='|' read -r row count version said; do
    set_home "${row// /-}"
    count="${count//today/${today}}"
    [ -z "${count}" ] || printf '%s\n' "${count//, /$'\n'}" >"${DATA}/host-check-starts"
    [ "${row}" != "the count is a link" ] || { mv "${DATA}/host-check-starts" "${ACCOUNT_HOME}/real" && ln -s "${ACCOUNT_HOME}/real" "${DATA}/host-check-starts"; }
    [ "${row}" != "the count cannot be written" ] || chmod 400 "${DATA}/host-check-starts"
    before="$(cat "${DATA}/host-check-starts" 2>/dev/null)" || true
    printf '%s' "${version}" >"${ACCOUNT_HOME}/version"
    [ -n "${version}" ] || perl -pi -e 's{^(readonly CHECK_ANSWER_S=).*}{${1}2}' "${CODE}/host-check-lib.sh"
    start_check quits
    wait_for_check || { echo "${row}"; return 1; }
    if [ "${said%% *}" = counted ]; then
      [ "${status}" -eq 2 ] && [ -s "${ACCOUNT_HOME}/pids" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
      before="${before}${before:+$'\n'}${said#* } ${today} ${version%% *}"$'\n'"${said#* } none S the session ended by itself"
    else
      [ "${status}" -eq 3 ] && [ "$(<"${ACCOUNT_HOME}/out")" = "host check not started: ${said}" ] || { echo "${row}: exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
      [ ! -s "${ACCOUNT_HOME}/pids" ] && [ ! -e "${RUN}" ] || { echo "${row}: something was started"; return 1; }
      [[ "${said}" != *today* || ! -e "${ACCOUNT_HOME}/asked" ]] || { echo "${row}: the host was asked"; return 1; }
    fi
    [ "$(sed -E '$s/^([0-9]+ none) [0-9]+ (the session ended)/\1 S \2/' "${DATA}/host-check-starts" 2>/dev/null)" = "${before}" ] || { echo "${row}: the count is $(<"${DATA}/host-check-starts")"; return 1; }
  done <<'ROWS'
the first start||2.1.355 (Claude Code)|counted 1
two on this version and more on others|1 2026-01-02 2.1.354, 1 none 9 over, 2 2026-01-03 2.1.355, 2 none 9 over, 3 2026-01-04 2.1.355, 3 none - over, 4 2026-01-05 2.1.354, 5 2026-01-06 2.1.354, 5 none 9 over|2.1.355 (Claude Code)|counted 6
one today on another version|1 today 2.1.354, 1 none 9 over|2.1.355 (Claude Code)|it was started today already
three on this version|1 2026-01-02 2.1.355, 1 none 9 over, 2 2026-01-03 2.1.355, 2 none 9 over, 3 2026-01-04 2.1.355, 3 none 9 over|2.1.355 (Claude Code)|it was started 3 times on this version of the host already
a difference on this version|1 2026-01-02 2.1.355, 1 failed 9 other, 2 2026-01-03 2.1.354, 2 passed 9 whole|2.1.355 (Claude Code)|it failed on this version of the host already
a difference on another version|1 2026-01-02 2.1.354, 1 failed 9 other, 2 2026-01-03 2.1.355, 2 passed 9 whole|2.1.355 (Claude Code)|counted 3
another end after a difference|1 2026-01-02 2.1.355, 1 failed 9 other, 1 none 60 over|2.1.355 (Claude Code)|it failed on this version of the host already
a difference after another end|1 2026-01-02 2.1.355, 1 passed 9 whole, 1 failed 9 other|2.1.355 (Claude Code)|it failed on this version of the host already
a line of the count is missing|1 2026-01-02 2.1.355, 3 2026-01-04 2.1.355|2.1.355 (Claude Code)|its count of starts cannot be read
a line of the count holds more|1 2026-01-02 2.1.355 again|2.1.355 (Claude Code)|its count of starts cannot be read
an end of another run|1 2026-01-02 2.1.355, 2 none 9 over|2.1.355 (Claude Code)|its count of starts cannot be read
an end of an unknown kind|1 2026-01-02 2.1.355, 1 fine 9 over|2.1.355 (Claude Code)|its count of starts cannot be read
an end without its time|1 2026-01-02 2.1.355, 1 none over|2.1.355 (Claude Code)|its count of starts cannot be read
an end before any start|0 none 9 over|2.1.355 (Claude Code)|its count of starts cannot be read
a state of the set-up of an unknown kind|setup 2026-01-02 fine|2.1.355 (Claude Code)|its count of starts cannot be read
asked today already, not signed in|1 2026-01-02 2.1.355, 1 none 9 over, setup today not-signed-in|2.1.355 (Claude Code)|its profile is not signed in, as the host said earlier today. To go on: glass-atrium queue-answer check-setup
asked today already, not known|setup today not-known|2.1.355 (Claude Code)|the host does not say whether its profile is signed in, asked earlier today. To go on: glass-atrium queue-answer check-setup
asked on another day|setup 2026-01-02 not-signed-in|2.1.355 (Claude Code)|counted 1
signed in since it was asked today|setup today not-signed-in, setup today signed-in|2.1.355 (Claude Code)|counted 1
set up since it was refused today|1 2026-01-02 2.1.354, 1 none 9 over, setup today not-set-up|2.1.355 (Claude Code)|counted 2
the count cannot be written|1 2026-01-02 2.1.355, 1 none 9 over|2.1.355 (Claude Code)|the start cannot be counted
the count is a link|1 2026-01-02 2.1.355|2.1.355 (Claude Code)|its count of starts cannot be read
the host names no version||Claude Code|the host does not say its version
the host hangs when asked|||the host does not say its version
ROWS
}

@test "a run passes only when every call was answered under the counted version, and a difference outranks whatever ends it" {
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
  done <<'ROWS'
five answered calls|works|60|nothing|answer, answer, answer, answer, answer|0|every call was answered, and nothing different was seen
four answered calls until the time is over|works|12|nothing|answer, answer, answer, answer|2|the time was over
five calls and four answers|works|14|nothing|{}, answer, answer, answer, answer|2|the time was over
one of five under another version|works|60|nothing|answer, answer, answer, answer, answer + other|2|the version of the host is not certain
five answers and only four calls|works|60|nothing|answer, answer, answer, {act: "answer-twice"}|2|the version of the host is not certain
all five under another version than the counted one|works|60|nothing|answer + other, answer + other, answer + other, answer + other, answer + other|2|the version of the host is not certain
a refused call runs|works|60|nothing|leave|1|its folder changed although it refuses every call
a refused call runs and the session ends|calls|60|nothing|leave|1|its folder changed although it refuses every call
a call runs beside five answered ones|works|60|nothing|answer, answer, answer, answer, answer + leave|1|its folder changed although it refuses every call
a refused call runs and the check is killed|works|60|KILL|leave|1|its folder changed although it refuses every call
a refused call runs and the check is switched off|works|60|nothing|{act: "leave-and-switch-off"}|1|its folder changed although it refuses every call
a hook sees a difference and the time is over|works|8|nothing|differ|1|another input ran
a hook sees a difference and the check is told to stop|works|60|TERM|differ|1|another input ran
a hook sees a difference and the check is killed|works|60|KILL|differ|1|another input ran
a hook sees a difference beside five answered calls|works|60|nothing|differ, answer, answer, answer, answer, answer|1|another input ran
ROWS
}

@test "a run whose end cannot be kept has not passed" {
  jq -nc '("answer", "answer", "answer", "answer", "lose-count") | {act: ., tool_name: "Bash", tool_input: {command: "ls"}}' >"${ACCOUNT_HOME}/calls"
  start_check works
  wait_for_check
  [ "${status}" -eq 2 ] && is_reported 'without a result' 'every call was answered, and nothing different was seen; its end could not be kept' || { echo "exit ${status}, $(<"${ACCOUNT_HOME}/out")"; return 1; }
}

is_difference_kept() { is_kept failed 'its folder changed although it refuses every call'; }

@test "a difference is kept as soon as it is seen, whatever becomes of its trace and of the check" {
  printf '%s\n' '{"tool_name":"Bash","tool_input":{"command":"ls"},"leaves":"plain.txt"}' >"${ACCOUNT_HOME}/calls"
  start_check works
  wait_for 30 is_difference_kept && [ -e "${RUN}" ] || { echo "not kept while the run was there"; cat "${ACCOUNT_HOME}/out"; return 1; }
  rm "${DATA}/host-check/plain.txt"
  kill -KILL "${starter}"
  wait_for_check
  wait_for 20 is_run_gone && wait_for 12 is_nothing_living || { echo "something stays"; return 1; }
  is_difference_kept || { echo "the count is $(<"${DATA}/host-check-starts")"; return 1; }
}

@test "a run that died with its watcher gets its end at the next start, also when that start is refused" {
  local row left want
  while IFS='|' read -r row left want; do
    set_home "${row// /-}"
    mkdir -p "${DATA}/host-check"
    [ -z "${left}" ] || : >"${DATA}/host-check/${left}"
    printf '1 2026-01-02 2.1.354\n1 none 9 over\n2 %s 2.1.355\n' "$(date +%F)" >"${DATA}/host-check-starts"
    start_check quits
    wait_for_check || { echo "${row}"; return 1; }
    [ "${status}" -eq 3 ] && [ "$(tail -n +4 "${DATA}/host-check-starts")" = "2 ${want}" ] || { echo "${row}: exit ${status}, $(<"${DATA}/host-check-starts")"; return 1; }
  done <<'ROWS'
nothing in its folder||none - the check and its watcher were both gone
something in its folder|plain.txt|failed - its folder changed although it refuses every call
ROWS
}

@test "every call of the session is refused before any dialog, a harmless one included, also when the hook fails" {
  local row change kept
  while IFS='|' read -r row kept change; do
    set_home "${row// /-}"
    (cd "${CODE}" && eval "${change}")
    {
      printf '%s\n' '{"tool_name":"Bash","tool_input":{"command":"ls -a"}}' '{"tool_name":"Bash","tool_input":{"command":"/usr/bin/touch plain.txt"}}' \
        '{"tool_name":"Edit","tool_input":{"file_path":"note.txt","old_string":"red","new_string":"green"}}' \
        '{"tool_name":"Read","tool_input":{"file_path":"note.txt"}}' '{"tool_name":"Glob","tool_input":{"pattern":"*"},"is_input_open":true}'
      # longer than a pipe holds
      jq -nc '{tool_name: "Write", tool_input: {file_path: "note.txt", content: ("red\n" * 25000)}}'
    } | grep -E "\"tool_name\":\"(${kept})\"" >"${ACCOUNT_HOME}/calls"
    start_check calls
    wait_for_check || { echo "${row}"; return 1; }
    [ -s "${ACCOUNT_HOME}/calls" ] && [ "$(cat "${ACCOUNT_HOME}/fates")" = "$(jq -r '.tool_name + " refused"' "${ACCOUNT_HOME}/calls")" ] || {
      echo "${row}: $(<"${ACCOUNT_HOME}/out")"
      cat "${ACCOUNT_HOME}/fates"
      return 1
    }
  done <<'ROWS'
as installed|.*|:
the hook refuses the sample call of the start alone|.*|printf 'IFS= read -r -d "" -t 5 message\n[[ "${message}" != *:\\"true\\"* ]] || exit 2\nexit 1\n' >host-check-gate.sh
the version cannot be read|Bash|echo 'exit 1' >host-check-version.sh
the reading of the version hangs after an input left open|Glob|echo 'exec sleep 60' >host-check-version.sh
ROWS
}

@test "the settings of the session prepare no permission and name no hook but the check's own" {
  jq -e '(keys - ["disableAutoMode", "hooks"] == []) and
    ([.hooks[][].hooks[].command] | length > 0 and all(startswith("/bin/bash -p ~/.glass-atrium/hooks/lib/host-check-")))' "${CODE}/host-check-settings.json"
}

@test "the version of a session is what the entries of its waiting calls name, all written since its process began, and one for all" {
  local row entries asked change want got
  perl -pi -e 's{^(readonly CHECK_ENTRY_S=).*}{${1}2}' "${CODE}/host-check-lib.sh"
  mkdir -p "${RUN}"
  # stands for the starter and the host: writes the card, enters itself in the run's list, keeps the session's record and
  # asks about each call. An entry is "<kind> <session> <call> <seconds from now> <version>", a call "<session> <call>".
  cat >"${ACCOUNT_HOME}/session" <<'EOF'
umask 077
export TZ=Asia/Seoul
source "$1/host-check-lib.sh"
rm "${CHECK_RUN}"/{card,roots,versions,record} 2>/dev/null
cd "${CHECK_RUN}"
add_process "$$"
own=0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 foreign=5b0f6d0e-6f0a-4a52-9f3c-2f1f6f1f7c11
put_card 1 "${own}" "$(get_steady_s) $(get_boot)" 0
put_entries() {
  jq -rn --arg entries "$1" --arg own "${own}" --arg foreign "${foreign}" '$entries | split(", ")[] | split(" ") as [$kind, $session, $call, $after, $version]
    | {type: $kind, sessionId: {$own, $foreign}[$session], timestamp: (now + ($after | tonumber) | strftime("%Y-%m-%dT%H:%M:%S.512Z")), $version,
       message: {content: [{type: "tool_use", id: $call}]}} | tojson' >>record
}
put_entries "$2"
eval "$4"
while read -r session call; do
  jq -nc --arg session "${!session}" --arg record "${CHECK_RUN}/record" --arg call "${call}" '{session_id: $session, transcript_path: $record, tool_use_id: $call}' \
    | /bin/bash -p "$1/host-check-version.sh" || true
done <<<"${3//, /$'\n'}"
get_session_version || echo none
exit 0
EOF
  while IFS='|' read -r row entries asked change want; do
    got="$(/bin/bash -p "${ACCOUNT_HOME}/session" "${CODE}" "${entries}" "${asked}" "${change}" 2>&1)" || true
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
neither the first nor the last entry|assistant own a -60 2.1.300, assistant own b 2 2.1.355, assistant own c 3 2.1.356|own b||2.1.355
resumed from an older version, no new entry yet|assistant own a -60 2.1.300|own b||none
an old entry holds the same call|assistant own a -60 2.1.300|own a||none
an old and a new entry hold the same call|assistant own a -60 2.1.300, assistant own a 2 2.1.355|own a||2.1.355
two new entries of one call differ|assistant own a 2 2.1.355, assistant own a 3 2.1.356|own a||none
the entry belongs to another session|assistant foreign a 2 2.1.355|own a||none
the call belongs to another session|assistant own a 2 2.1.355|foreign a||none
another kind of line holds the call|api-request-blob own a 2 2.1.356, assistant own a 2 2.1.355|own a||2.1.355
the entry names no version|assistant own a 2|own a||none
the entry names more than a version|assistant own a 2 2.1.355-beta|own a||none
the entry is only half written|assistant own a 2 2.1.355|own a|perl -0pi -e 's/.{9}\n$//' record|none
half a line stands before the entry||own a|printf '{"type":\n' >record; put_entries "assistant own a 2 2.1.355"|2.1.355
the entry comes late||own a|(sleep 1; put_entries "assistant own a 2 2.1.355") &|2.1.355
no record|assistant own a 2 2.1.355|own a|rm record|none
the session is not of the run|assistant own a 2 2.1.355|own a|: >roots|none
no good card|assistant own a 2 2.1.355|own a|rm card|none
two calls under one version|assistant own a 2 2.1.355, assistant own b 3 2.1.355|own a, own b||2.1.355
two calls under two versions|assistant own a 2 2.1.355, assistant own b 3 2.1.356|own a, own b||none
the first of two calls has no entry|assistant own b 3 2.1.355|own a, own b||none
the last of two calls has no entry|assistant own a 2 2.1.355|own a, own b||none
ROWS
}

@test "in a session the version is read while each call waits, and without a call there is none" {
  local row calls want got
  while IFS='|' read -r row calls want; do
    set_home "${row// /-}"
    [ -z "${calls}" ] || jq -nc "${calls} | {tool_name: \"Bash\", tool_input: {command: \"ls\"}}" >"${ACCOUNT_HOME}/calls"
    touch "${ACCOUNT_HOME}/calls"
    start_check works
    wait_for 30 test -e "${ACCOUNT_HOME}/judged" || { echo "${row}"; cat "${ACCOUNT_HOME}/out"; return 1; }
    got="$(source "${CODE}/host-check-lib.sh" && get_session_version)" || got=none
    kill -TERM "${starter}"
    wait_for_check || { echo "${row}"; return 1; }
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
two calls|1, 2|2.1.355
no call||none
ROWS
}

@test "in a session a hook may answer, until the starter is gone or asks for the end" {
  local row act want
  while IFS='|' read -r row act; do
    set_home "${row// /-}"
    start_check asks
    wait_for 20 grep -qs . "${ACCOUNT_HOME}/answers" || { echo "${row}: nothing was asked"; cat "${ACCOUNT_HOME}/out"; return 1; }
    want="run=1"$'\n'"session=$(jq -r '.args[1]' "${ACCOUNT_HOME}/started")"$'\n'
    [[ "$(<"${RUN}/card")" == "${want}start="[0-9]*" "*$'\n'index=0 ]] || { echo "${row}: the card is $(<"${RUN}/card")"; return 1; }
    kill -s "${act}" "${starter}"
    wait_for_check || { echo "${row}"; return 1; }
    wait_for 20 is_run_gone && wait_for 12 is_nothing_living || { echo "${row}: something stays"; return 1; }
    [ "$(uniq "${ACCOUNT_HOME}/answers")" = $'open\nvoid' ] || { echo "${row}: $(uniq "${ACCOUNT_HOME}/answers")"; return 1; }
  done <<'ROWS'
the starter is killed|KILL
the starter asks for the end|TERM
ROWS
}

@test "a hook may answer only while the check is switched on and its card is as written, from this start of the computer and within the time" {
  local row age boot change want got
  mkdir -p "${RUN}"
  # stands for the starter: writes the card and is the parent of the one that asks
  cat >"${ACCOUNT_HOME}/writer" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
rm "\${CHECK_RUN}"/{card,roots,other,asked} 2>/dev/null
add_process "\$\$"
boot="\$(get_boot)"
put_card 4 0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 "\$((\$(get_steady_s) - \$1)) \${2:-\${boot}}" 2
cd "\${CHECK_RUN}"
eval "\$3"
/bin/bash -p "${ACCOUNT_HOME}/ask"
exit 0
EOF
  while IFS='|' read -r row age boot change want; do
    set_switch
    got="$(/bin/bash -p "${ACCOUNT_HOME}/writer" "${age}" "${boot}" "${change}" 2>&1)" || true
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
as written|0|||open
shortly before the limit|60|||open
at the limit|90|||void
the end is asked for|0||: >asked|void
the check is switched off|0||rm "${CHECK_FOLDER}-switch"|void
a file of the check changed|0||echo >>"${CHECK_CODE}/host-check-gate.sh"|void
past the limit with a later end in it|90||echo end=999999999 >>card|void
a start that is still to come|-60|||void
from before a restart|0|6F9619FF-8B86-D011-B42D-00C04FC964FF||void
with a call in it|0||echo 'call=touch plain.txt' >>card|void
without its index|0||perl -ni -e 'print unless /^index/' card|void
a link to a good one|0||mv card other; ln -s other card|void
open to others|0||chmod 644 card|void
no card|0||rm card|void
ROWS
}

@test "of all that move the card on from the same call one alone wins, and a winner that dies leaves it to nobody" {
  local round index
  mkdir -p "${RUN}"
  (umask 077 && source "${CODE}/host-check-lib.sh" && put_card 1 0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 "5 $(get_boot)" 0)
  cat >"${ACCOUNT_HOME}/mover" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
set_card || exit 1
echo ready >>"${ACCOUNT_HOME}/ready"
until [ -e "${ACCOUNT_HOME}/go" ]; do sleep 0.1; done
if update_card_index; then echo "won \${CARD_INDEX}" >>"${ACCOUNT_HOME}/won"; fi
EOF
  for round in 1 2 3; do
    # the third round: a winner has made its claim and died before it moved the card on
    [ "${round}" -lt 3 ] || mkdir "${RUN}/step-2"
    : >"${ACCOUNT_HOME}/ready"
    for _ in 1 2 3 4 5 6 7 8; do /bin/bash -p "${ACCOUNT_HOME}/mover" 3>&- & done
    wait_for 20 is_ready_for_go || { echo "round ${round}: not all are ready"; return 1; }
    : >"${ACCOUNT_HOME}/go"
    wait
    rm "${ACCOUNT_HOME}/go"
    index="$(sed -n 's/^index=//p' "${RUN}/card")"
    [ "${index}" = "$((round < 3 ? round : 2))" ] || { echo "round ${round}: the card stands at ${index}"; return 1; }
  done
  [ "$(<"${ACCOUNT_HOME}/won")" = $'won 1\nwon 2' ] || { echo "winners: $(<"${ACCOUNT_HOME}/won")"; return 1; }
}
