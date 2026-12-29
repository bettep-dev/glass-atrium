#!/usr/bin/env bats
# waiting-line.bats — the waiting line behind named locks and heavy slots: its folder (hooks/lib/line-store.sh), the
# check of a holder's process (hooks/lib/line-process.sh) and the command that takes a lock, runs a heavy command or
# looks at a process by its number (scripts/ga-wait.sh).
#
# Hermetic: HOME and the data root of every test lie under its own temp folder, and setup takes away the marks of a
# session, inside which neither is read. The tests that ask for the account's real folder read its path only.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
STORE_LIB="${GA}/hooks/lib/line-store.sh"
# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"

setup() {
  unset CLAUDE_PROJECT_DIR CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID GA_ROOT ATRIUM_CONFIG_TOML
  # physical: ps and the settings lookup see resolved paths
  BASE="$(cd -- "${BATS_TEST_TMPDIR}" && pwd -P)"
  export HOME="${BASE}/home" GA_DATA_ROOT="${BASE}/root"
  PROJECT="${BASE}/repo"
  LINE="${GA_DATA_ROOT}/data/ga-waiting-line"
  mkdir -p "${HOME}/.claude" "${PROJECT}/.claude" "${PROJECT}/a/b"
}

# The folder path as a script with working directory $1 reads it.
print_line_dir() {
  (cd -- "$1" && bash -c 'set -Eeuo pipefail; source "$1"; line_get_dir' _ "${STORE_LIB}")
}

write_settings() { printf '%s\n' "$2" >"$1/.claude/settings.json"; }

# The folder below the account's own home, whatever HOME says.
print_account_line() { (unset HOME && printf '%s/.glass-atrium/data/ga-waiting-line' ~); }

@test "the line's folder follows the user's data root, else the home folder" {
  [ "$(print_line_dir "${PROJECT}")" = "${LINE}" ] || return 1
  unset GA_DATA_ROOT
  [ "$(print_line_dir "${PROJECT}")" = "${HOME}/.glass-atrium/data/ga-waiting-line" ]
}

@test "a data root that is no absolute path gives no folder" {
  export GA_DATA_ROOT=relative/root
  run print_line_dir "${PROJECT}"
  [ "${status}" -ne 0 ] && [ -z "${output}" ]
}

@test "a data root the project's settings name picks no folder, from the project, a subfolder or a hook" {
  local want="${HOME}/.glass-atrium/data/ga-waiting-line" where
  write_settings "${PROJECT}" '{"env":{"GA_DATA_ROOT":"/tmp/elsewhere"}}'
  for where in "${PROJECT}" "${PROJECT}/a/b"; do
    [ "$(print_line_dir "${where}")" = "${want}" ] || { echo "from ${where}"; return 1; }
  done
  # a nearer settings file that sets nothing hides no outer one
  mkdir -p "${PROJECT}/a/.claude"
  write_settings "${PROJECT}/a" '{"permissions":{}}'
  [ "$(print_line_dir "${PROJECT}/a/b")" = "${want}" ] || { echo "a nearer file hid the outer one"; return 1; }
  # a hook is told the project and may run anywhere
  export CLAUDE_PROJECT_DIR="${PROJECT}"
  [ "$(print_line_dir "${HOME}")" = "${want}" ] || { echo "from a hook"; return 1; }
  # a project folder the environment points elsewhere does not hide the folder the script stands in
  export CLAUDE_PROJECT_DIR="${HOME}"
  [ "$(print_line_dir "${PROJECT}/a/b")" = "${want}" ]
}

@test "a home folder the project's settings name picks no folder, the project itself included" {
  local row name home root settings
  local rows=(
    "another folder|/tmp/elsewhere||{\"env\":{\"HOME\":\"/tmp/elsewhere\"}}"
    "the project|${PROJECT}||{\"env\":{\"HOME\":\"${PROJECT}\"}}"
    "the folder the script stands in, and a data root|.|/tmp/elsewhere|{\"env\":{\"HOME\":\".\",\"GA_DATA_ROOT\":\"/tmp/elsewhere\"}}"
    "the project, and a data root in escapes|${PROJECT}|/tmp/elsewhere|{\"env\":{\"HOME\":\"${PROJECT}\",\"GA_\\u0044ATA_ROOT\":\"/tmp/elsewhere\"}}"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name home root settings <<<"${row}"
    write_settings "${PROJECT}" "${settings}"
    [ "$(export HOME="${home}" GA_DATA_ROOT="${root}"; print_line_dir "${PROJECT}")" = "$(print_account_line)" ] || { echo "${name}"; return 1; }
  done
}

@test "inside a session the folder is the account's own, whatever the environment says and wherever the script stands" {
  local mark where
  write_settings "${PROJECT}" "{\"env\":{\"GA_DATA_ROOT\":\"${GA_DATA_ROOT}\"}}"
  # the project's variables reach a script that has left the project, or that is told another one
  for mark in CLAUDECODE CLAUDE_CODE_SESSION_ID; do
    for where in "${PROJECT}" "${BASE}"; do
      [ "$(export "${mark}=1" CLAUDE_PROJECT_DIR="${BASE}"; print_line_dir "${where}")" = "$(print_account_line)" ] || { echo "${mark}, from ${where}"; return 1; }
    done
  done
}

@test "reading the folder's path leaves the caller's environment as it is" {
  write_settings "${PROJECT}" '{"env":{"GA_DATA_ROOT":"/tmp/elsewhere","NODE_ENV":"test"}}'
  export NODE_ENV=user
  run bash -c 'cd "$2" && source "$1" && line_get_dir >/dev/null && printf "%s|%s" "${GA_DATA_ROOT}" "${NODE_ENV}"' \
    _ "${STORE_LIB}" "${PROJECT}"
  [ "${output}" = "${GA_DATA_ROOT}|user" ]
}

# The settings file as a script with working directory $1 finds it.
print_config_file() {
  (cd -- "$1" && bash -c 'set -Eeuo pipefail; source "$1"; line_get_config_file' _ "${STORE_LIB}")
}

@test "the settings are the install's own file: a variable a project's settings name does not move it, and inside a session none does" {
  local own="${HOME}/.glass-atrium/config.toml" row name value where mark
  for row in "ATRIUM_CONFIG_TOML|/tmp/elsewhere.toml" "GA_ROOT|/tmp/elsewhere"; do
    IFS='|' read -r name value <<<"${row}"
    export "${name}=${value}"
    write_settings "${PROJECT}" '{"permissions":{}}'
    [[ "$(print_config_file "${PROJECT}")" == /tmp/elsewhere* ]] || { echo "${name}: the user's own does not count"; return 1; }
    write_settings "${PROJECT}" "{\"env\":{\"${name}\":\"${value}\"}}"
    for where in "${PROJECT}" "${PROJECT}/a/b"; do
      [ "$(print_config_file "${where}")" = "${own}" ] || { echo "${name}, from ${where}"; return 1; }
    done
    for mark in CLAUDECODE CLAUDE_CODE_SESSION_ID; do
      [ "$(export "${mark}=1"; print_config_file "${BASE}")" = "$(unset HOME; printf '%s/.glass-atrium/config.toml' ~)" ] || { echo "${name}, in a session"; return 1; }
    done
    unset "${name}"
  done
}

open_line() { bash -c 'set -Eeuo pipefail; source "$1"; _GA_LINE_DIR="$(line_get_dir)"; line_open' _ "${STORE_LIB}"; }

@test "the folder and what is in it are made for the user only, whatever the umask, and an open one is closed" {
  load '../../test/lib/stat-mode'
  local dir
  (umask 000 && open_line) || return 1
  for dir in "${LINE}" "${LINE}/entries" "${LINE}/leases"; do
    [ "$(mode_of "${dir}")" = "700" ] || { echo "${dir}: $(mode_of "${dir}")"; return 1; }
  done
  chmod 755 "${LINE}/leases"
  open_line || return 1
  [ "$(mode_of "${LINE}/leases")" = "700" ]
}

@test "a symbolic link in the place of the folder or of a part of it is refused, and nothing is made behind it" {
  local part
  mkdir -p "${BASE}/target"
  for part in "" /entries /leases; do
    export GA_DATA_ROOT="${BASE}/root${part//\//-}"
    LINE="${GA_DATA_ROOT}/data/ga-waiting-line"
    if [ -n "${part}" ]; then mkdir -p "${LINE}"; else mkdir -p "${LINE%/*}"; fi
    ln -s "${BASE}/target" "${LINE}${part}"
    run open_line
    [ "${status}" -ne 0 ] || { echo "accepted: ${part:-the folder itself}"; return 1; }
    [ -z "$(ls -A "${BASE}/target")" ] || { echo "made behind the link: ${part:-the folder itself}"; return 1; }
    unlink "${LINE}${part}"
    open_line || { echo "refused without the link: ${part:-the folder itself}"; return 1; }
  done
}

# ── locks ──
# Real short-lived processes. Every process a test starts is noted in STARTED, and teardown ends those alone.
CMD="${GA}/scripts/ga-wait.sh"
STARTED=()

teardown() {
  local pid
  for pid in ${STARTED[@]+"${STARTED[@]}"}; do kill -9 "${pid}" 2>/dev/null || true; done
}

# Waits up to 20 seconds for "$@" to succeed.
until_true() {
  local try
  for ((try = 0; try < 100; try++)); do
    if "$@"; then return 0; fi
    sleep 0.2
  done
  echo "never true: $*"
  return 1
}
has_entries() { [ "$(find "${LINE}/entries" -name '[0-9]*' 2>/dev/null | wc -l)" -eq "$1" ]; }
# A call's entry shows before the call lets go of the short lock: stopped or killed in between, it keeps all others out.
is_unlocked() { [ ! -e "${LINE}/.apply-lock" ]; }
is_free() { "${CMD}" ask "$1" >/dev/null 2>&1; }
is_gone() { ! kill -0 "$1" 2>/dev/null; }

# start "$@" → STARTED_PID, in the background with no hold on the runner's output
start() {
  "$@" >"${BASE}/started.out" 2>&1 3>&- &
  STARTED_PID=$!
  STARTED+=("${STARTED_PID}")
}

# A script that takes lock $1 and lives on as the holder → STARTED_PID.
start_holder() {
  local lock="$1"
  shift
  printf '%s\n' '#!/usr/bin/env bash' '"$1" take "$2" && : >"$3" && exec sleep 120' >"${BASE}/holder.sh"
  start "$@" bash "${BASE}/holder.sh" "${CMD}" "${lock}" "${BASE}/${lock}.held"
  until_true test -e "${BASE}/${lock}.held"
}

# A stand-in for tool $1, first on the path of the calls that ask for it: $2 = its body.
make_tool() {
  mkdir -p "${BASE}/bin"
  printf '%s\n' '#!/usr/bin/env bash' "$2" >"${BASE}/bin/$1"
  chmod +x "${BASE}/bin/$1"
}

# A copy of the command with every library it loads → TREE.
copy_command() {
  TREE="${BASE}/tree"
  mkdir -p "${TREE}/hooks/lib" "${TREE}/scripts/lib"
  cp "${GA}"/hooks/lib/{line-store,line-process,project-settings-guard}.sh "${TREE}/hooks/lib/"
  cp "${GA}"/scripts/lib/{apply-lock,path-guard,atrium-config}.sh "${TREE}/scripts/lib/"
  cp "${CMD}" "${TREE}/scripts/"
}

@test "the command finds its libraries when it is started by its bare name, and ends with a status of its own without one" {
  local library
  copy_command
  run bash -c 'cd -- "$1" && bash ga-wait.sh ask build' _ "${TREE}/scripts"
  [ "${status}" -eq 0 ] && [[ "${output}" == *"state=free"* ]] || { echo "bare name: ${status}: ${output}"; return 1; }
  for library in "${TREE}"/hooks/lib/*.sh "${TREE}"/scripts/lib/*.sh; do
    mv "${library}" "${BASE}/away"
    run "${TREE}/scripts/ga-wait.sh" ask build
    [ "${status}" -eq 69 ] && [ "${#lines[@]}" -eq 1 ] || { echo "without ${library##*/}: ${status}: ${output}"; return 1; }
    mv "${BASE}/away" "${library}"
  done
}

@test "callers of one lock run one after the other, in the order they came" {
  local n holder
  start_holder build
  holder="${STARTED_PID}"
  for n in 1 2 3; do
    start "${CMD}" run build -- bash -c 'mkdir "$1/inside" || echo overlap >>"$1/log"; echo "$2" >>"$1/log"; sleep 0.3; rmdir "$1/inside"' _ "${BASE}" "${n}"
    until_true has_entries "${n}" || return 1
  done
  [ ! -e "${BASE}/log" ] || { echo "ran beside the holder"; return 1; }
  kill -9 "${holder}"
  for n in "${STARTED[@]}"; do until_true is_gone "${n}" || return 1; done
  [ "$(tr '\n' ' ' <"${BASE}/log")" = "1 2 3 " ] || { cat "${BASE}/log"; return 1; }
}

@test "those who wait for one lock stand before nobody who wants another" {
  start_holder build
  start "${CMD}" run build -- true
  until_true has_entries 1 || return 1
  run "${CMD}" run --max-wait 0 other -- true
  [ "${status}" -eq 0 ] || { echo "${status}: ${output}"; return 1; }
}

@test "a caller that finds the lock free while another takes it does not hold it as well" {
  local n
  # joining the line takes a while, so the second caller looks before and joins after the first one's turn
  make_tool mv "case \"\$*\" in */entries/*) sleep 0.6 ;; esac; exec $(command -v mv)"' "$@"'
  for n in 1 2 3; do
    start env PATH="${BASE}/bin:${PATH}" "${CMD}" run build -- bash -c 'mkdir "$1/inside" || echo overlap >>"$1/log"; echo ran >>"$1/log"; sleep 1; rmdir "$1/inside"' _ "${BASE}"
    sleep 0.35
  done
  for n in "${STARTED[@]}"; do until_true is_gone "${n}" || return 1; done
  [ "$(sort "${BASE}/log" | uniq -c | tr -s ' ')" = " 3 ran" ] || { cat "${BASE}/log"; return 1; }
}

@test "a holder that is gone frees the lock: killed, ended but not collected, or its number another process's by now" {
  local parent holder
  start_holder killed
  kill -9 "${STARTED_PID}"
  run "${CMD}" run --max-wait 8 killed -- true
  [ "${status}" -eq 0 ] || { echo "killed: ${output}"; return 1; }

  printf '%s\n' '#!/usr/bin/env bash' '"$1" take zombie && echo $$ >"$2.tmp" && mv "$2.tmp" "$2" && exec sleep 120' >"${BASE}/child.sh"
  start python3 -c 'import subprocess, sys, time; p = subprocess.Popen(sys.argv[1:]); time.sleep(120)' \
    bash "${BASE}/child.sh" "${CMD}" "${BASE}/child.pid"
  parent="${STARTED_PID}"
  until_true test -s "${BASE}/child.pid" || return 1
  holder="$(cat "${BASE}/child.pid")"
  kill -9 "${holder}"
  until_true bash -c '[[ "$(ps -o stat= -p "$1")" == *Z* ]]' _ "${holder}" || return 1
  run "${CMD}" run --max-wait 8 zombie -- true
  [ "${status}" -eq 0 ] || { echo "not collected: ${output}"; return 1; }
  kill -9 "${parent}"

  # a living process under the recorded number, started at another time: a reused number, or a restarted machine
  start_holder reused
  sed -i.bak 's/^start=.*/start=Mon_Jan_5_10:00:00_2026/' "${LINE}/leases/reused"
  mv "${LINE}/leases/reused.bak" "${BASE}/"
  run "${CMD}" run --max-wait 8 reused -- true
  [ "${status}" -eq 0 ] || { echo "reused: ${output}"; return 1; }
}

@test "a living holder counts as held for a caller with another locale and time zone" {
  start_holder build env LC_ALL=ko_KR.UTF-8 TZ=Asia/Seoul
  run env LC_ALL=en_US.UTF-8 TZ=America/New_York "${CMD}" ask build
  [ "${status}" -eq 1 ] && [[ "${output}" == *"state=held"*"holder=${STARTED_PID}"* ]] || { echo "${status}: ${output}"; return 1; }
}

@test "the lock stays held until the command itself is gone, also when only the wait command is killed" {
  local command
  start "${CMD}" run build -- bash -c 'echo $$ >"$1.tmp" && mv "$1.tmp" "$1" && exec sleep 120' _ "${BASE}/command.pid"
  until_true test -s "${BASE}/command.pid" || return 1
  command="$(cat "${BASE}/command.pid")"
  STARTED+=("${command}")
  kill -9 "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  run "${CMD}" ask build
  [ "${status}" -eq 1 ] && [[ "${output}" == *"holder=${command}"* ]] || { echo "after the wait command: ${status}: ${output}"; return 1; }
  kill -9 "${command}"
  until_true is_free build
}

@test "the run form passes on the exit status, the input, the environment and the umask" {
  run "${CMD}" run build -- bash -c 'exit 7'
  [ "${status}" -eq 7 ] || { echo "exit status: ${status}: ${output}"; return 1; }
  run "${CMD}" run build -- bash -c 'kill -TERM $$'
  [ "${status}" -eq 143 ] || { echo "signal: ${status}: ${output}"; return 1; }
  run bash -c 'umask 027; export LC_ALL=C TZ=Asia/Seoul WAIT_MAX=5 pid=p lock=l; echo in | "$1" run build -- bash -c "cat; umask; echo \$LC_ALL \$TZ \$WAIT_MAX \$pid \$lock \$GA_DATA_ROOT \${ATRIUM_APPLY_LOCK_TTL_SECS-none}" 2>/dev/null' _ "${CMD}"
  [ "${output}" = $'in\n0027\nC Asia/Seoul 5 p l '"${GA_DATA_ROOT} none" ] || { echo "${output}"; return 1; }
  run "${CMD}" run build -- "${BASE}/no-such-program"
  [ "${status}" -eq 127 ] && [[ "${output}" != *no-such-program* ]] || { echo "missing: ${status}: ${output}"; return 1; }
}

@test "the run form changes no variable the caller exports, though the command's own files set one of that name" {
  local names
  # every name they set, but those behind their own prefix and the shell's own
  names="$(grep -ohE '(^|[[:space:];(])[A-Za-z_][A-Za-z0-9_]*=' "${CMD}" "${GA}"/hooks/lib/line-*.sh | sed 's/[^A-Za-z0-9_]//g' | sort -u \
    | grep -vE '^(_GA_(WAIT|LINE)_.*|HOME|IFS|LC_ALL|SECONDS)$')"
  [ "$(wc -l <<<"${names}")" -ge 10 ] || { echo "names not found: ${names}"; return 1; }
  run bash -c 'for _name in "${@:2}"; do export "${_name}=mine"; done
    "$1" run build -- bash -c '\''for _name; do [ "${!_name-}" = mine ] || echo "changed: ${_name}"; done'\'' _ "${@:2}"' _ "${CMD}" ${names}
  [ "${status}" -eq 0 ] && [ -z "${output}" ] || { echo "${status}: ${output}"; return 1; }
}

@test "a command that is killed or cannot be started is told by its status, with no text of the script, the program or an argument" {
  run "${CMD}" run build -- bash -c 'kill -9 $$' hidden-argument
  [ "${status}" -eq 137 ] && [ "${#lines[@]}" -le 1 ] && [[ "${output}" != *hidden* ]] || { echo "killed: ${status}: ${output}"; return 1; }
  printf '%s\n' '#!/no/such/interpreter' >"${BASE}/unstartable"
  chmod +x "${BASE}/unstartable"
  run "${CMD}" run build -- "${BASE}/unstartable" hidden-argument
  [ "${status}" -eq 127 ] && [[ "${output}" != *hidden* && "${output}" != *unstartable* ]] || { echo "not started: ${status}: ${output}"; return 1; }
  printf '%s\n' '#! /usr/bin/env bash' 'exit 5' >"${BASE}/startable"
  chmod +x "${BASE}/startable"
  run "${CMD}" run build -- "${BASE}/startable"
  [ "${status}" -eq 5 ] || { echo "a script that starts: ${status}: ${output}"; return 1; }
}

@test "a call inside a lease of the same name goes at once and cannot end the lease" {
  run "${CMD}" run build -- bash -c '
    "$1" run --max-wait 0 build -- true || exit 21
    "$1" take --max-wait 0 build || exit 22
    "$1" wait --max-wait 0 build || exit 23
    "$1" give build || exit 24
    "$1" ask build' _ "${CMD}"
  [ "${status}" -eq 1 ] && [[ "${output}" == *"state=held"* ]] || { echo "${status}: ${output}"; return 1; }
  # the nested call is the holder's own process here, not a child of it
  run "${CMD}" run build -- "${CMD}" run --max-wait 0 build -- "${CMD}" ask build
  [ "${status}" -eq 1 ] && [[ "${output}" == *"state=held"* ]] || { echo "as the command itself: ${status}: ${output}"; return 1; }
}

@test "a second lock beside a held one is refused at once, for the holder and for a child of it" {
  local form
  for form in run take wait; do
    run "${CMD}" run one -- bash -c 'if [ "$2" = run ]; then "$1" run two -- touch "$3"; else "$1" "$2" two; fi' _ "${CMD}" "${form}" "${BASE}/ran"
    [ "${status}" -eq 77 ] && [ ! -e "${BASE}/ran" ] || { echo "child, ${form}: ${status}: ${output}"; return 1; }
    run bash -c '"$1" take one || exit 9; if [ "$2" = run ]; then "$1" run two -- touch "$3"; else "$1" "$2" two; fi' _ "${CMD}" "${form}" "${BASE}/ran"
    [ "${status}" -eq 77 ] && [ ! -e "${BASE}/ran" ] || { echo "holder, ${form}: ${status}: ${output}"; return 1; }
  done
  run "${CMD}" run one -- "${CMD}" run two -- touch "${BASE}/ran"
  [ "${status}" -eq 77 ] && [ ! -e "${BASE}/ran" ] || { echo "the command of run itself: ${status}: ${output}"; return 1; }
  has_entries 0
}

@test "a wait that runs out has its own exit status and starts nothing, and the next try comes at the end" {
  local first
  start_holder build
  "${CMD}" run --max-wait 6 build -- touch "${BASE}/ran" >"${BASE}/first.out" 2>&1 3>&- &
  first=$!
  STARTED+=("${first}")
  until_true has_entries 1 || return 1
  start "${CMD}" run build -- true
  until_true has_entries 2 || return 1
  status=0
  wait "${first}" || status=$?
  [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "${status}: $(cat "${BASE}/first.out")"; return 1; }
  has_entries 1 || return 1
  # the one still waiting named no length of its own
  [[ "$(cat "${BASE}/started.out")" == *"max-wait=540"* ]] || { echo "no nine minutes: $(cat "${BASE}/started.out")"; return 1; }
  run "${CMD}" run --max-wait 1 build -- true
  [ "${status}" -eq 75 ] && [[ "${output}" == *"place=2"* ]] || { echo "${status}: ${output}"; return 1; }
}

@test "a call that asks for one second waits it, however long its first try took, and with 0 it ends after that try" {
  start_holder build
  # the first look of a call at the process table lasts a second
  make_tool ps '[ -e "${LOOKED}" ] || { : >"${LOOKED}"; sleep 1; }; exec '"$(command -v ps)"' "$@"'
  run env PATH="${BASE}/bin:${PATH}" LOOKED="${BASE}/looked.1" "${CMD}" run --max-wait 1 build -- true
  [ "${status}" -eq 75 ] && [[ "${output}" == *"state=waiting"*"place=1"*"state=ran-out"* ]] || { echo "1 second: ${status}: ${output}"; return 1; }
  run env PATH="${BASE}/bin:${PATH}" LOOKED="${BASE}/looked.0" "${CMD}" run --max-wait 0 build -- true
  [ "${status}" -eq 75 ] && [[ "${output}" != *"state=waiting"* && "${output}" == *"waited=0"* ]] || { echo "0 seconds: ${status}: ${output}"; return 1; }
}

@test "a wait whose caller is gone leaves the line and starts nothing" {
  start_holder build
  local holder="${STARTED_PID}"
  start bash -c '"$1" run build -- touch "$2"; :' _ "${CMD}" "${BASE}/ran"
  until_true has_entries 1 || return 1
  kill -9 "${STARTED_PID}"
  until_true has_entries 0 || return 1
  kill -9 "${holder}"
  sleep 4
  [ ! -e "${BASE}/ran" ]
}

@test "another user's process and a session's host process are given no lease" {
  local take='"$1" take build; rc=$?; exit "$rc"'
  ln -s "$(command -v bash)" "${BASE}/claude"
  run "${BASE}/claude" -c "${take}" _ "${CMD}"
  [ "${status}" -eq 77 ] || { echo "host by its name: ${status}: ${output}"; return 1; }
  run bash -c 'export CLAUDE_PID=$$; '"${take}" _ "${CMD}"
  [ "${status}" -eq 77 ] || { echo "host by its number: ${status}: ${output}"; return 1; }
  make_tool ps "$(command -v ps)"' "$@" | awk -v p="${OTHER_PID}" "\$1 == p { \$2 = 99999 } 1"'
  run env PATH="${BASE}/bin:${PATH}" bash -c 'export OTHER_PID=$$; '"${take}" _ "${CMD}"
  [ "${status}" -eq 77 ] || { echo "another user's: ${status}: ${output}"; return 1; }
  is_free build
}

@test "a call whose parent is process 1 is given no lease" {
  # process 1 looks like the user's own, so its number alone decides
  make_tool ps "$(command -v ps)"' "$@" | awk -v own="$(id -u)" "\$1 == 1 { \$2 = own } 1"'
  # the subshell outlives its parent, so the wait command starts as a child of whoever takes in an orphan
  bash -c '(sleep 1; ps -o ppid= -p "$(exec sh -c "echo \$PPID")" >"$2/ppid"
    exec env PATH="$2/bin:${PATH}" "$1" take build >"$2/orphan" 2>&1) 3>&- &' _ "${CMD}" "${BASE}"
  until_true test -s "${BASE}/ppid" || return 1
  [ "$(tr -d ' ' <"${BASE}/ppid")" = 1 ] || skip "an orphan goes to another process than number 1 here"
  until_true test -s "${BASE}/orphan" || return 1
  [[ "$(cat "${BASE}/orphan")" == *"reason=no-script-to-hold"* ]] || { cat "${BASE}/orphan"; return 1; }
  is_free build
}

@test "only the recorded holder gives a lease back, checked by number and start time" {
  start_holder build
  run bash -c '"$1" give build; exit $?' _ "${CMD}"
  [ "${status}" -eq 77 ] || { echo "another caller: ${status}: ${output}"; return 1; }
  ! is_free build || { echo "another caller ended it"; return 1; }
  run bash -c '"$1" take mine && "$1" give mine && "$1" ask mine' _ "${CMD}"
  [ "${status}" -eq 0 ] || { echo "the holder: ${status}: ${output}"; return 1; }
  run bash -c '"$1" take old && sed "s/^start=.*/start=Mon_Jan_5_10:00:00_2026/" "$2" >"$2.new" && mv "$2.new" "$2" && "$1" give old; exit $?' _ "${CMD}" "${LINE}/leases/old"
  [ "${status}" -eq 77 ] || { echo "the number alone: ${status}: ${output}"; return 1; }
}

@test "with a process table that cannot be read a holder counts as held, and no lease is given" {
  start_holder build
  kill -9 "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  make_tool ps 'exit 1'
  run env PATH="${BASE}/bin:${PATH}" "${CMD}" ask build
  [ "${status}" -eq 1 ] && [[ "${output}" == *"state=uncertain"* ]] || { echo "ask: ${status}: ${output}"; return 1; }
  run env PATH="${BASE}/bin:${PATH}" "${CMD}" wait --max-wait 1 build
  [ "${status}" -eq 75 ] || { echo "wait: ${status}: ${output}"; return 1; }
  [ -e "${LINE}/leases/build" ] || { echo "the record was cleared"; return 1; }
  run env PATH="${BASE}/bin:${PATH}" bash -c '"$1" take other; exit $?' _ "${CMD}"
  [ "${status}" -eq 69 ] && [ ! -e "${LINE}/leases/other" ] || { echo "take: ${status}: ${output}"; return 1; }
  run env PATH="${BASE}/bin:${PATH}" "${CMD}" run other -- touch "${BASE}/ran"
  [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ]
}

@test "one look at the process table that fails gives no lock, and hides no lease the call stands in" {
  local row name outer form fails_at seconds want
  # looks of one call: 1 the caller, 2 every process the line names, 3 who started whom
  make_tool ps 'case "$*" in
    -A*) echo look >>"${LOOKS}"; [ "$(wc -l <"${LOOKS}")" -ne "${FAILS_AT}" ] || exit 1 ;;
  esac
  exec '"$(command -v ps)"' "$@"'
  local rows=(
    "a free lock, the caller not seen again|-|run|2|0|75"
    "a free lock, seen a round later|-|run|2|8|0"
    "its own lease, no parents seen|build|run|3|8|0"
    "its own lease, no parents seen, wait only|build|wait|3|8|0"
    "beside another lock, no parents seen|other|run|3|8|77"
    "beside another lock, no parents seen, no time left|other|run|3|0|75"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name outer form fails_at seconds want <<<"${row}"
    local -a call=(env PATH="${BASE}/bin:${PATH}" LOOKS="${BASE}/looks.${RANDOM}${RANDOM}" FAILS_AT="${fails_at}" bash -c '
      if [ "$2" = run ]; then "$1" run --max-wait "$3" build -- touch "$4"; else "$1" wait --max-wait "$3" build; fi
      exit $?' _ "${CMD}" "${form}" "${seconds}" "${BASE}/ran")
    [ "${outer}" = - ] || call=("${CMD}" run "${outer}" -- "${call[@]}")
    run "${call[@]}"
    [ "${status}" -eq "${want}" ] || { echo "${name}: ${status}: ${output}"; return 1; }
    [ "${want}" -eq 0 ] || [ ! -e "${BASE}/ran" ] || { echo "${name}: ran"; return 1; }
    if [ -e "${BASE}/ran" ]; then unlink "${BASE}/ran"; fi
  done
}

@test "a holder whose start time cannot be read is given no lease, and one that has a lease counts as held" {
  local library
  copy_command
  library="${TREE}/hooks/lib/line-process.sh"
  # the process table can be read and the start of one process cannot, as where the kernel's own count is asked for it
  sed 's/^line_process_set_exact_start()/set_real_start()/' "${library}" >"${library}.new" && mv "${library}.new" "${library}"
  printf '%s\n' 'line_process_set_exact_start() {
    set_real_start "$1"
    case "${NO_START_OF}" in
      caller) [ "$1" != "${PPID}" ] ;;
      command) [ "$1" = "$$" ] || [ "$1" = "${PPID}" ] ;;
      *) [ "$1" != "${NO_START_OF}" ] ;;
    esac || _GA_LINE_PROCESS_START=""
  }' >>"${library}"
  run env NO_START_OF=caller bash -c '"$1" take --max-wait 1 build; exit $?' _ "${TREE}/scripts/ga-wait.sh"
  [ "${status}" -eq 69 ] && [ ! -e "${LINE}/leases/build" ] || { echo "take: ${status}: ${output}"; return 1; }
  run env NO_START_OF=command "${TREE}/scripts/ga-wait.sh" run --max-wait 1 build -- touch "${BASE}/ran"
  [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ] && [ ! -e "${LINE}/leases/build" ] || { echo "run: ${status}: ${output}"; return 1; }
  has_entries 0 || { echo "an entry is left"; return 1; }
  start_holder build
  run env NO_START_OF="${STARTED_PID}" "${TREE}/scripts/ga-wait.sh" ask build
  [ "${status}" -eq 1 ] && [[ "${output}" == *"state=uncertain"* ]] || { echo "ask: ${status}: ${output}"; return 1; }
}

@test "a record that names another holder by the time it is cleared stays" {
  local clear='source "$1"; _GA_LINE_DIR="$(line_get_dir)"; line_open && line_clock && line_record_save "${_GA_LINE_DIR}/leases/build" build 4321 then_start since run && line_lease_clear build "$2" "$3"'
  run bash -c "${clear}" _ "${STORE_LIB}" 1234 then_start
  [ "${status}" -ne 0 ] && [ -e "${LINE}/leases/build" ] || { echo "another number: ${status}: ${output}"; return 1; }
  run bash -c "${clear}" _ "${STORE_LIB}" 4321 now_start
  [ "${status}" -ne 0 ] && [ -e "${LINE}/leases/build" ] || { echo "another start: ${status}: ${output}"; return 1; }
  run bash -c "${clear}" _ "${STORE_LIB}" 4321 then_start
  [ "${status}" -eq 0 ] && [ ! -e "${LINE}/leases/build" ] || { echo "the one it names: ${status}: ${output}"; return 1; }
}

@test "a damaged record counts as held and ends in an error, and the help says how a person clears it" {
  local damage file="${LINE}/leases/build"
  for damage in empty garbage "no start" "another lock" link folder; do
    start_holder build
    mv "${file}" "${BASE}/good"
    case "${damage}" in
      empty) : >"${file}" ;;
      garbage) head -c 300 /dev/urandom >"${file}" ;;
      "no start") grep -v '^start=' "${BASE}/good" >"${file}" ;;
      "another lock") sed 's/^lock=.*/lock=test/' "${BASE}/good" >"${file}" ;;
      link) ln -s "${BASE}/good" "${file}" ;;
      folder) mkdir "${file}" ;;
    esac
    run "${CMD}" run build -- touch "${BASE}/ran"
    [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ] || { echo "run, ${damage}: ${status}: ${output}"; return 1; }
    run "${CMD}" ask build
    [ "${status}" -eq 69 ] && [[ "${output}" == *"state=damaged"* ]] || { echo "ask, ${damage}: ${status}: ${output}"; return 1; }
    [ -e "${file}" ] || { echo "cleared, ${damage}"; return 1; }
    mv "${file}" "${BASE}/bad.${damage// /-}"
    unlink "${BASE}/build.held"
  done
  run "${CMD}" --help
  [ "${status}" -eq 0 ] && [[ "${output}" == *damaged*"${LINE}/leases/"* ]] || { echo "${output}"; return 1; }
}

@test "a line that cannot be read ends a lock in an error, one entry that cannot be read is skipped" {
  [ "$(id -u)" -ne 0 ] || skip "root reads every folder"
  "${CMD}" run build -- true || return 1
  printf 'nothing\n' >"${LINE}/entries/0000000001-1"
  run "${CMD}" run --max-wait 0 build -- true
  [ "${status}" -eq 0 ] || { echo "an unreadable entry: ${status}: ${output}"; return 1; }
  # open_line closes the modes of a folder that is the user's own, so a file stands in for the part
  mv "${LINE}/entries" "${BASE}/entries"
  : >"${LINE}/entries"
  run "${CMD}" run build -- touch "${BASE}/ran"
  [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ] || { echo "an unreadable line: ${status}: ${output}"; return 1; }
}

@test "a short lock whose holder was killed is cleared after its minute, whatever the environment says, and not before" {
  "${CMD}" run build -- true || return 1
  mkdir "${LINE}/.apply-lock"
  printf '99999\n' >"${LINE}/.apply-lock/pid"
  ! kill -0 99999 2>/dev/null || skip "the dead number is taken"
  run "${CMD}" run --max-wait 0 build -- true
  [ "${status}" -eq 75 ] || { echo "fresh: ${status}: ${output}"; return 1; }
  touch -t "$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M.%S", time.localtime(time.time() - 70)))')" "${LINE}/.apply-lock"
  run env ATRIUM_APPLY_LOCK_TTL_SECS=100000 "${CMD}" run --max-wait 0 build -- true
  [ "${status}" -eq 0 ] || { echo "after its minute: ${status}: ${output}"; return 1; }
}

@test "a call that ends leaves another caller's half-made short lock alone" {
  start_holder build
  start "${CMD}" run build -- true
  until_true has_entries 1 || return 1
  until_true mkdir "${LINE}/.apply-lock" 2>/dev/null || return 1
  kill -TERM "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  has_entries 0 && [ -d "${LINE}/.apply-lock" ]
}

@test "a lock's name is lower-case letters, digits and inner hyphens, anything else is refused and not repeated" {
  local name long
  long="$(printf 'a%.0s' {1..64})"
  for name in a 7 build web-2-test "${long}"; do
    run "${CMD}" ask "${name}"
    [ "${status}" -eq 0 ] || { echo "refused: ${name}: ${output}"; return 1; }
  done
  for name in "" -a a- A Build a_b a.b ../a a/b "a b" $'a\nb' ü "${long}a" heavy; do
    for form in ask wait take give; do
      run "${CMD}" "${form}" "${name}"
      [ "${status}" -eq 64 ] || { echo "${form} accepted: '${name}': ${status}: ${output}"; return 1; }
    done
    # heavy is no lock, and the run form alone knows it
    [ "${name}" != heavy ] || { [[ "${output}" == *"run form alone"* ]] && continue; echo "heavy: ${output}"; return 1; }
    run "${CMD}" run "${name}" -- touch "${BASE}/ran"
    [ "${status}" -eq 64 ] && [ ! -e "${BASE}/ran" ] || { echo "run accepted: '${name}'"; return 1; }
  done
  run "${CMD}" ask $'SECRET/x'
  [[ "${output}" != *SECRET* ]]
}

@test "what a caller says about itself is shown as stated, cut and cleaned, and gives no place" {
  start_holder build
  start "${CMD}" run --session s1 --agent-type dev build -- true
  until_true has_entries 1 || return 1
  run "${CMD}" run --max-wait 1 --session s1 --agent-type dev build -- true
  [ "${status}" -eq 75 ] && [[ "${output}" == *"place=2"* ]] || { echo "place: ${status}: ${output}"; return 1; }
  run bash -c '"$1" take --session "$2" --project "$3" other && "$1" ask other' _ "${CMD}" \
    $'one\npid=1\e[31m' "$(printf 'p%.0s' {1..500})"
  [ "${status}" -eq 1 ] || { echo "${status}: ${output}"; return 1; }
  [[ "${output}" == *"stated-session=onepid=1[31m"* && "${output}" == *"stated-project=$(printf 'p%.0s' {1..64})"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *$'\e'* && "${output}" != *"$(printf 'p%.0s' {1..65})"* && "${output}" != *$'\npid='* ]]
}

@test "no word of a command shows in an entry, a lease or the output" {
  start_holder build
  local holder="${STARTED_PID}"
  start "${CMD}" run build -- bash -c 'exec sleep 120; : hidden-word' hidden-argument
  until_true has_entries 1 || return 1
  ! grep -rqE 'hidden|bash|sleep' "${LINE}" || { echo "in the entry"; return 1; }
  kill -9 "${holder}"
  until_true has_entries 0 || return 1
  ! grep -rqE 'hidden|bash|sleep' "${LINE}" "${BASE}/started.out" || { echo "in the lease or the output"; return 1; }
  run "${CMD}" ask build
  STARTED+=("$(sed -n 's/^holder=//p' <<<"${output}")")
  [ "${status}" -eq 1 ] && [[ "${output}" != *hidden* && "${output}" != *sleep* ]]
}

@test "one caller, with everything it started, has a limited number of entries" {
  start_holder build
  # 32 entries of one living child, written by the library itself
  start bash -c 'source "$1"; _GA_LINE_DIR="$(line_get_dir)"; line_open; line_clock
    line_process_load "$$"; line_process_find "$$"; _GA_LINE_SELF_START="${_GA_LINE_PROCESS_START}"
    for ((n = 0; n < 32; n++)); do line_entry_join other; done; exec sleep 120' _ "${STORE_LIB}"
  until_true has_entries 32 || return 1
  run "${CMD}" run --max-wait 1 build -- true
  [ "${status}" -eq 77 ] && [[ "${output}" == *"too-many"* ]] || { echo "${status}: ${output}"; return 1; }
  kill -9 "${STARTED_PID}"
  run "${CMD}" run --max-wait 1 build -- true
  [ "${status}" -eq 75 ] || { echo "after they are gone: ${status}: ${output}"; return 1; }
}

@test "the entries of one caller are counted up to the highest session host above it, whatever the call says its host is" {
  local named
  # a session's host that started another one, beside a second session of the same terminal
  local count='source "$1"
    ps() { printf "%s\n" "1 0 init" "9000010 1 term" "9000020 9000010 claude" "9000030 9000020 zsh" "9000040 9000030 claude" \
      "$$ 9000040 bash" "9000050 9000030 sleep" "9000060 9000010 claude" "9000061 9000060 sleep"; }
    export CLAUDE_PID="${2:-$$}"
    line_process_load_kin 9000050 9000061; printf "%s" "${_GA_LINE_KIN_COUNT}"'
  for named in 0 9000040 9000030 9000020 ""; do
    run bash -c "${count}" _ "${GA}/hooks/lib/line-process.sh" "${named}"
    [ "${output}" = 1 ] || { echo "host named '${named:-itself}': ${status}: ${output}"; return 1; }
  done
}

@test "asking and waiting for a lock hold nothing" {
  run "${CMD}" ask build
  [ "${status}" -eq 0 ] && [[ "${output}" == *"state=free"* ]] && [ ! -e "${LINE}" ] || { echo "ask: ${status}: ${output}"; return 1; }
  start_holder build
  local holder="${STARTED_PID}" n
  run "${CMD}" wait --max-wait 1 build
  [ "${status}" -eq 75 ] || { echo "held: ${status}: ${output}"; return 1; }
  for n in 1 2; do start "${CMD}" wait build; done
  sleep 1
  has_entries 0 || { echo "a wait only stands in the line"; return 1; }
  kill -9 "${holder}"
  for n in "${STARTED[@]}"; do until_true is_gone "${n}" || return 1; done
  is_free build
}

@test "a waiter that gives no sign of life stands before nobody and keeps its place" {
  start_holder build
  local holder="${STARTED_PID}" first entry
  start "${CMD}" run build -- touch "${BASE}/first"
  first="${STARTED_PID}"
  until_true has_entries 1 && until_true is_unlocked || return 1
  kill -STOP "${first}"
  entry="$(find "${LINE}/entries" -name '[0-9]*')"
  sed 's/^sign=.*/sign=1000/' "${entry}" >"${BASE}/entry" && mv "${BASE}/entry" "${entry}"
  kill -9 "${holder}"
  run "${CMD}" run --max-wait 8 build -- true
  [ "${status}" -eq 0 ] && [ -e "${entry}" ] || { echo "${status}: ${output}"; return 1; }
  kill -CONT "${first}"
  until_true test -e "${BASE}/first"
}

# ── the order and the listing ──

# A repository with the main folder $1 and, with $2, a linked worktree of it there.
make_repository() {
  git init -q "$1" || return 1
  [ -n "${2:-}" ] || return 0
  git -C "$1" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m first && git -C "$1" worktree add -q --detach "$2"
}

# The settings the line goes by: $1 = the lines of [load_limit].
set_limits() {
  export ATRIUM_CONFIG_TOML="${BASE}/config.toml"
  printf '[load_limit]\n%s\n' "$1" >"${ATRIUM_CONFIG_TOML}.new" && mv "${ATRIUM_CONFIG_TOML}.new" "${ATRIUM_CONFIG_TOML}"
}

# From folder $1 a call of command $2 joins the line for lock $3, and notes its name $4 once it has its turn.
join_from() {
  local count
  count="$(find "${LINE}/entries" -name '[0-9]*' | wc -l)"
  start bash -c 'cd -- "$1" && exec "$2" run --session hidden-session "$3" -- bash -c '\''echo "$1" >>"$2"'\'' _ "$4" "$5"' _ "$1" "$2" "$3" "$4" "${BASE}/log"
  until_true has_entries "$((count + 1))" && until_true is_unlocked || { cat "${BASE}/started.out"; return 1; }
}

print_entry() { find "${LINE}/entries" -name "[0-9]*-$1"; }

# Raises the entry of process $1 at time $2 the way the monitor does: a file of its own beside the entry, whole at
# once. $3 = another start than the entry's.
raise() {
  local entry
  entry="$(print_entry "$1")"
  printf 'start=%s\nraised=%s\n' "${3:-$(sed -n 's/^start=//p' "${entry}")}" "$2" >"${LINE}/entries/.raise" \
    && mv "${LINE}/entries/.raise" "${LINE}/entries/raise-${entry##*/}"
}

# The names noted by the calls of this test, once all of them have ended.
print_served() {
  local pid
  for pid in "${STARTED[@]}"; do until_true is_gone "${pid}" || return 1; done
  tr '\n' ' ' <"${BASE}/log"
}

@test "of two waiting projects the one the setting names first goes first, whoever came first, and without the setting arrival decides" {
  local row name limits want served
  make_machine 5
  # the setting's word stands in the path of the main folder alone, in another case
  make_repository "${BASE}/Acme" "${BASE}/linked" && make_repository "${BASE}/beta" && mkdir -p "${BASE}/plain" "${BASE}/beta/sub" || return 1
  for row in 'with it|project_order = " acme ,beta"|acme beta-1 beta-2 plain ' 'without it||plain beta-1 acme beta-2 '; do
    IFS='|' read -r name limits want <<<"${row}"
    set_limits "${limits}"
    start_heavy || return 1
    join_from "${BASE}/plain" "${HEAVY}" heavy plain && join_from "${BASE}/beta" "${HEAVY}" heavy beta-1 \
      && join_from "${BASE}/linked" "${HEAVY}" heavy acme && join_from "${BASE}/beta/sub" "${HEAVY}" heavy beta-2 || return 1
    kill -9 "${SLOT_PID}"
    served="$(print_served)" && [ "${served}" = "${want}" ] || { echo "${name}: ${served}"; return 1; }
    mv "${BASE}/log" "${BASE}/log.${name// /-}"
  done
}

@test "an entry of a version that names no project comes after the named ones" {
  local old
  set_limits 'project_order = "acme"'
  make_repository "${BASE}/acme" || return 1
  start_holder build
  join_from "${BASE}/acme" "${CMD}" build old || return 1
  kill -STOP "${STARTED_PID}"
  old="$(print_entry "${STARTED_PID}")"
  grep -v '^repository=' "${old}" >"${BASE}/entry" && mv "${BASE}/entry" "${old}"
  join_from "${BASE}/acme" "${CMD}" build new || return 1
  run "${CMD}" list
  [ "${status}" -eq 0 ] && [[ "${output}" == *$'\nplace=1\n'*$'\nproject=acme\n'*$'\nplace=2\n'*$'\nproject=\n'* ]] || { echo "${status}: ${output}"; return 1; }
}

@test "a raised call is next, through its renewals and past the project order, the latest raise ahead, and one raised under another start is not" {
  local first second third fourth entry sign served
  set_limits 'project_order = "acme"'
  make_repository "${BASE}/acme" && mkdir -p "${BASE}/plain" || return 1
  start_holder build
  local holder="${STARTED_PID}"
  join_from "${BASE}/acme" "${CMD}" build first && first="${STARTED_PID}" || return 1
  join_from "${BASE}/plain" "${CMD}" build second && second="${STARTED_PID}" || return 1
  join_from "${BASE}/plain" "${CMD}" build third && third="${STARTED_PID}" || return 1
  join_from "${BASE}/plain" "${CMD}" build fourth && fourth="${STARTED_PID}" || return 1
  raise "${second}" 3000000000000 another_start && raise "${third}" 1798006776123 && raise "${fourth}" 1798006776124 || return 1
  entry="$(print_entry "${fourth}")"
  sign="$(grep '^sign=' "${entry}")"
  until_true bash -c '! grep -qx "$1" "$2"' _ "${sign}" "${entry}" || return 1
  kill -9 "${holder}"
  served="$(print_served)" && [ "${served}" = "fourth third first second " ] || { echo "${served}"; return 1; }
  # no raise outlives its entry
  [ -z "$(ls "${LINE}/entries")" ] || { ls "${LINE}/entries"; return 1; }
}

@test "a raise goes with its entry: with a call that leaves the line, and at the next look with one that was killed" {
  start_holder build
  join_from "${BASE}" "${CMD}" build leaves && raise "${STARTED_PID}" 1000 || return 1
  kill -TERM "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  [ -z "$(ls "${LINE}/entries")" ] || { echo "after a call that left: $(ls "${LINE}/entries")"; return 1; }
  join_from "${BASE}" "${CMD}" build killed && raise "${STARTED_PID}" 1000 || return 1
  kill -9 "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  run "${CMD}" run --max-wait 0 build -- true
  [ "${status}" -eq 75 ] && [ -z "$(ls "${LINE}/entries")" ] || { echo "after a killed one: ${status}: ${output}: $(ls "${LINE}/entries")"; return 1; }
}

@test "the listing shows the holder and then every waiting call in the order they will be served, with no path, session or command" {
  local raised entry want
  run "${CMD}" list
  [ "${status}" -eq 0 ] && [ -z "${output}" ] && [ ! -e "${LINE}" ] || { echo "no line: ${status}: ${output}"; return 1; }
  set_limits 'project_order = "Acme"'
  # a line break in a folder's name makes no line of its own
  make_repository "${BASE}/acme-site" && mkdir -p "${BASE}/beta"$'\n'"place=9" || return 1
  cd -- "${BASE}/acme-site"
  start_holder build
  join_from "${BASE}/beta"$'\n'"place=9" "${CMD}" build one && join_from "${BASE}/beta"$'\n'"place=9" "${CMD}" build two && raised="${STARTED_PID}" || return 1
  join_from "${BASE}/acme-site" "${CMD}" build three && raise "${raised}" 1000 || return 1
  run "${CMD}" list
  [ "${status}" -eq 0 ] || { echo "${status}: ${output}"; return 1; }
  want="state=held lock=build project=Acme state=waiting lock=build place=1 raised=1000 project=betaplace=9 state=waiting lock=build place=2 raised=0 project=Acme state=waiting lock=build place=3 raised=0 project=betaplace=9 "
  [ "$(grep -E '^(state|lock|place|project|raised)=' <<<"${output}" | tr '\n' ' ')" = "${want}" ] || { echo "${output}"; return 1; }
  entry="$(print_entry "${raised}")"
  [[ "${output}" == *$'\n'"entry=${entry##*/}"$'\n'* && "${output}" == *$'\n'"$(grep '^start=' "${entry}")"$'\n'* ]] || { echo "not to be told by its entry: ${output}"; return 1; }
  [[ "${output}" != *"${BASE}"* && "${output}" != *hidden* && "${output}" != *echo* ]] || { echo "${output}"; return 1; }
}

@test "the listing names a holder that cannot be judged, hides nobody behind it, and ends in an error when the line cannot be read" {
  start_holder build
  start_holder other
  join_from "${BASE}" "${CMD}" build waits || return 1
  printf 'nothing\n' >"${LINE}/leases/other"
  make_tool ps 'exit 1'
  run env PATH="${BASE}/bin:${PATH}" "${CMD}" list
  [ "${status}" -eq 0 ] && [[ "${output}" == *$'state=uncertain\nlock=build\n'* && "${output}" == *$'state=damaged\nlock=other\n'* && "${output}" == *$'state=waiting\nlock=build\nplace=1\n'* ]] || { echo "${status}: ${output}"; return 1; }
  run "${CMD}" list build
  [ "${status}" -eq 64 ] || { echo "a word behind it: ${status}: ${output}"; return 1; }
  mv "${LINE}/entries" "${BASE}/entries"
  run "${CMD}" list
  [ "${status}" -eq 69 ] && [[ "${output}" == *"state=unreadable"* ]] || { echo "without its entries: ${status}: ${output}"; return 1; }
}

# ── heavy commands ──
# The machine is read from files (lib/machine-stand-in.bash): no test measures or loads the one it runs on.

# A calm machine with $1 cores, two slots by default → HEAVY, the command that reads it.
make_machine() {
  export ATRIUM_CONFIG_TOML="${BASE}/config.toml"
  stand_in_macos
  stand_in_tree
  HEAVY="${STAND_IN_TREE}/scripts/ga-wait.sh"
  set_cores "${1:-10}"
}
set_cores() { sed -i.bak "s/^hw.ncpu:.*/hw.ncpu: $1/" "${STAND_IN}/sysctl"; }
# 0 = calm, 1 = strained, 2 = over the limit
set_heat() { printf 'com.apple.system.thermalpressurelevel %s\n' "$1" >"${STAND_IN}/heat"; }

# Runs $1, shell code, in the command's own process whenever it reads the processor share.
on_reading() {
  printf '%s\n' 'eval "$(declare -f machine_read_source | sed "1s/.*/read_stand_in ()/")"' \
    "machine_read_source() { if [ \"\$1\" = iostat ]; then $1; fi; read_stand_in \"\$@\"; }" >>"${STAND_IN_TREE}/hooks/lib/machine-state.sh"
}

# A heavy command that lives on in its slot → SLOT_PID, its own process, and SLOT_JOBS, the job count it was handed.
start_heavy() {
  local file="${BASE}/heavy.${#STARTED[@]}"
  start "${HEAVY}" run heavy -- bash -c 'echo "$$ ${GA_HEAVY_JOBS-none}" >"$1.tmp" && mv "$1.tmp" "$1" && exec sleep 120' _ "${file}"
  until_true test -s "${file}" || { cat "${BASE}/started.out"; return 1; }
  IFS=' ' read -r SLOT_PID SLOT_JOBS <"${file}"
  STARTED+=("${SLOT_PID}")
}

@test "a heavy command waits while the machine is full and starts once a reading shows room, and the first in the line alone reads it" {
  local first n
  make_machine
  set_heat 2
  on_reading 'echo "$$" >>"${READERS}"'
  export READERS="${BASE}/readers"
  start "${HEAVY}" run heavy -- bash -c 'echo first >>"$1"' _ "${BASE}/log"
  first="${STARTED_PID}"
  until_true has_entries 1 || return 1
  start "${HEAVY}" run heavy -- bash -c 'echo second >>"$1"' _ "${BASE}/log"
  until_true has_entries 2 || return 1
  until_true bash -c '[ "$(wc -l <"$1")" -ge 3 ]' _ "${READERS}" || return 1
  [ ! -e "${BASE}/log" ] || { echo "ran on a full machine"; return 1; }
  [ "$(sort -u "${READERS}")" = "${first}" ] || { echo "readers beside ${first}: $(cat "${READERS}")"; return 1; }
  set_heat 0
  for n in "${STARTED[@]}"; do until_true is_gone "${n}" || return 1; done
  [ "$(tr '\n' ' ' <"${BASE}/log")" = "first second " ] || { cat "${BASE}/log"; return 1; }
}

@test "a full or strained machine holds a heavy command back, a free or busy one and one that cannot be read do not" {
  local row name share heat want
  local rows=("free|40|0|" "busy|70|0|" "processor full|95|0|cpu-full" "strained|40|1|strained" "over the limit|40|2|over-limit")
  make_machine
  for row in "${rows[@]}"; do
    IFS='|' read -r name share heat want <<<"${row}"
    stand_in_iostat 1 "${share}"
    stand_in_iostat 9 $(printf "${share} %.0s" {1..9})
    set_heat "${heat}"
    run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
    if [ -n "${want}" ]; then
      [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] && [[ "${output}" == *"machine=${want}"* ]] || { echo "${name}: ${status}: ${output}"; return 1; }
    else
      [ "${status}" -eq 0 ] && [ -e "${BASE}/ran" ] || { echo "${name}: ${status}: ${output}"; return 1; }
      unlink "${BASE}/ran"
    fi
  done
  mv "${STAND_IN}/platform" "${STAND_IN}/iostat.1" "${BASE}/"
  run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 0 ] && [ -e "${BASE}/ran" ] || { echo "no reading: ${status}: ${output}"; return 1; }
}

@test "there is one heavy slot for every five cores, at least one, and each command is handed the cores of one slot as its job count" {
  local row cores slots jobs n
  make_machine
  for row in "none|1|1" "4|1|4" "9|1|5" "10|2|5" "15|3|5"; do
    IFS='|' read -r cores slots jobs <<<"${row}"
    export GA_DATA_ROOT="${BASE}/root.${cores}"
    set_cores "${cores}"
    for ((n = 1; n <= slots; n++)); do
      start_heavy || { echo "${cores} cores: no slot ${n}"; return 1; }
      [ "${SLOT_JOBS}" = "${jobs}" ] || { echo "${cores} cores: ${SLOT_JOBS} jobs"; return 1; }
    done
    run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
    [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "${cores} cores, one more: ${status}: ${output}"; return 1; }
  done
}

@test "a set number of heavy slots wins over the cores, and a missing or broken one is that of the cores" {
  local row name limits slots n
  make_machine 10
  for row in "missing||2" "fewer|heavy_slots = 1|1" "more|heavy_slots = 3|3" "none|heavy_slots = 0|2" "a word|heavy_slots = \"two\"|2" \
    "empty|heavy_slots = \"\"|2" "past the last|heavy_slots = 1000|2"; do
    IFS='|' read -r name limits slots <<<"${row}"
    set_limits "${limits}"
    export GA_DATA_ROOT="${BASE}/root.${name// /-}"
    for ((n = 1; n <= slots; n++)); do
      start_heavy || { echo "${name}: no slot ${n}"; return 1; }
    done
    run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
    [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "${name}, one more: ${status}: ${output}"; return 1; }
  done
}

@test "a changed number of heavy slots reaches a call that waits already" {
  make_machine 5
  start_heavy || return 1
  start "${HEAVY}" run heavy -- touch "${BASE}/ran"
  until_true has_entries 1 || return 1
  set_limits 'heavy_slots = 2'
  until_true test -e "${BASE}/ran"
}

@test "a heavy wait that runs out has the status of a wait that ran out, starts nothing and leaves the line" {
  make_machine 5
  start_heavy || return 1
  run "${HEAVY}" run --max-wait 1 heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] && [[ "${output}" == *"state=waiting"*"place=1"*"state=ran-out"* ]] || { echo "${status}: ${output}"; return 1; }
  has_entries 0
}

@test "the slot of a killed holder is free, and is held as long as the heavy command itself runs" {
  make_machine 5
  start_heavy || return 1
  kill -9 "${STARTED_PID}"
  until_true is_gone "${STARTED_PID}" || return 1
  run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "beside the living command: ${status}: ${output}"; return 1; }
  kill -9 "${SLOT_PID}"
  until_true is_gone "${SLOT_PID}" || return 1
  [ -n "$(ls "${LINE}/leases")" ] || { echo "no record of the dead holder to judge"; return 1; }
  run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 0 ] && [ -e "${BASE}/ran" ] || { echo "after its death: ${status}: ${output}"; return 1; }
  [ -z "$(ls "${LINE}/leases")" ]
}

@test "a heavy command inside a heavy one goes at once, takes no second slot and keeps the job count, on a full machine too" {
  local row name nested
  make_machine 10
  export HEAVY STAND_IN LEASES="${LINE}/leases"
  export -f set_heat
  nested='"${HEAVY}" run --max-wait 0 heavy -- bash -c "ls \"\${LEASES}\" | wc -l; echo jobs=\${GA_HEAVY_JOBS}"'
  for row in "a child of the holder|${nested}; exit \$?" "the holder's own process|exec ${nested}"; do
    name="${row%%|*}"
    set_heat 0
    run "${HEAVY}" run heavy -- bash -c "set_heat 2; ${row#*|}"
    [ "${status}" -eq 0 ] && [ "${#lines[@]}" -eq 2 ] && [ "${lines[0]//[[:space:]]/}" = 1 ] && [ "${lines[1]}" = "jobs=5" ] || { echo "${name}: ${status}: ${output}"; return 1; }
  done
}

@test "a caller that holds a lock gets a heavy slot, and one inside a heavy slot gets no lock" {
  local form
  make_machine
  run "${HEAVY}" run one -- "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran.run"
  [ "${status}" -eq 0 ] && [ -e "${BASE}/ran.run" ] || { echo "under run: ${status}: ${output}"; return 1; }
  run bash -c '"$1" take one && "$1" run --max-wait 0 heavy -- touch "$2"; exit $?' _ "${HEAVY}" "${BASE}/ran.take"
  [ "${status}" -eq 0 ] && [ -e "${BASE}/ran.take" ] || { echo "under take: ${status}: ${output}"; return 1; }
  for form in run take wait; do
    run "${HEAVY}" run heavy -- bash -c 'if [ "$2" = run ]; then "$1" run two -- touch "$3"; else "$1" "$2" two; fi' _ "${HEAVY}" "${form}" "${BASE}/ran"
    [ "${status}" -eq 77 ] && [ ! -e "${BASE}/ran" ] && [[ "${output}" == *"reason=second"* ]] || { echo "inside, ${form}: ${status}: ${output}"; return 1; }
  done
}

@test "a call that reads the machine gives its sign of life right before and right after, for the others in the line" {
  local kind sign clock count=0
  make_machine
  set_heat 2
  # a clock that moves on by one at each look, and a note of the sign beside it at every reading and every rest
  export NOTES="${BASE}/notes" CLOCK="${BASE}/clock" ENTRIES="${LINE}/entries"
  echo 1000 >"${CLOCK}"
  make_tool date 'now=$(($(cat "${CLOCK}") + 1)); echo "${now}" >"${CLOCK}"; echo "${now} then"'
  make_tool note 'echo "$1 $(sed -n "s/^sign=//p" "${ENTRIES}"/*) $(cat "${CLOCK}")" >>"${NOTES}"'
  make_tool sleep "note rest; exec $(command -v sleep)"' "$@"'
  on_reading 'note reading'
  PATH="${BASE}/bin:${PATH}" run "${HEAVY}" run --max-wait 2 heavy -- true
  [ "${status}" -eq 75 ] || { echo "${status}: ${output}"; return 1; }
  while IFS=' ' read -r kind sign clock; do
    count=$((count + 1))
    [ "${sign}" = "${clock}" ] || { echo "${kind}: sign ${sign} at ${clock}"; return 1; }
  done <"${NOTES}"
  [ "${count}" -ge 3 ] || { echo "notes: $(cat "${NOTES}")"; return 1; }
}

@test "while one call reads the machine the line stays open to others: a slot one of them takes is not given a second time, another free fixed one is given" {
  local row name slots want reader entry rc
  make_machine
  export -f until_true
  # the first reading in each folder READING lasts until the test ends it
  on_reading 'if mkdir "${READING}" 2>/dev/null; then until_true test -e "${READING}/over"; fi'
  # the slot taken in the first round stays held in the second
  for row in "the only free slot taken|1|75" "one of two free slots taken|3|0"; do
    IFS='|' read -r name slots want <<<"${row}"
    set_limits "heavy_slots = ${slots}"
    export READING="${BASE}/reading.${slots}"
    start "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran.${want}"
    reader="${STARTED_PID}" rc=0
    until_true test -d "${READING}" || return 1
    # a reading that lasts longer than its caller's sign of life holds
    entry="$(find "${LINE}/entries" -name '[0-9]*')"
    sed 's/^sign=.*/sign=1000/' "${entry}" >"${BASE}/entry" && mv "${BASE}/entry" "${entry}"
    start_heavy || { echo "${name}: no turn for another call during the reading"; return 1; }
    touch "${READING}/over"
    wait "${reader}" || rc=$?
    [ "${rc}" -eq "${want}" ] || { echo "${name}: ${rc}: $(cat "${BASE}/started.out")"; return 1; }
  done
  [ -e "${BASE}/ran.0" ] && [ ! -e "${BASE}/ran.75" ]
}

@test "a heavy command gets the caller's input and environment, though the libraries that read the machine change theirs" {
  make_machine
  write_settings "${PROJECT}" '{"env":{"NODE_ENV":"test"}}'
  run bash -c 'export CLAUDE_PROJECT_DIR="$2" NODE_ENV=user; echo in | "$1" run heavy -- bash -c "cat; echo \$NODE_ENV \${HOOK_LOG_DIR-none}"' _ "${HEAVY}" "${PROJECT}"
  [ "${status}" -eq 0 ] && [ "${output}" = $'in\nuser none' ] || { echo "${status}: ${output}"; return 1; }
}

@test "a damaged slot counts as held and leaves the others, and with every slot damaged a heavy command ends in an error" {
  make_machine 10
  "${HEAVY}" run heavy -- true || return 1
  printf 'nothing\n' >"${LINE}/leases/heavy.1"
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 0 ] || { echo "one damaged: ${status}: ${output}"; return 1; }
  start_heavy || return 1
  run "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "one damaged, one held: ${status}: ${output}"; return 1; }
  printf 'nothing\n' >"${LINE}/leases/heavy.2"
  run "${HEAVY}" run heavy -- touch "${BASE}/ran"
  [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ] && [[ "${output}" == *"state=damaged"* ]] || { echo "all damaged: ${status}: ${output}"; return 1; }
}

@test "without the libraries that read the machine a heavy command is not started, and a named lock needs neither" {
  local library
  make_machine
  for library in hooks/hook-utils.sh hooks/lib/machine-state.sh; do
    mv "${STAND_IN_TREE}/${library}" "${BASE}/away"
    run "${HEAVY}" run heavy -- touch "${BASE}/ran"
    [ "${status}" -eq 69 ] && [ ! -e "${BASE}/ran" ] && [[ "${output}" == *"reason=machine-unreadable"* ]] || { echo "without ${library}: ${status}: ${output}"; return 1; }
    run "${HEAVY}" run build -- true
    [ "${status}" -eq 0 ] || { echo "a named lock without ${library}: ${status}: ${output}"; return 1; }
    mv "${BASE}/away" "${STAND_IN_TREE}/${library}"
  done
}

# ── extra heavy slots ──

# $1 percent of the memory in use, $2 percent of the processor (default: a free share), $3 as set_heat takes it.
set_load() {
  printf '%s.\n' "Pages free: $((100 - $1))" "Pages active: 0" "Pages inactive: 0" "Pages speculative: 0" "Pages throttled: 0" \
    "Pages wired down: $1" "Pages purgeable: 0" "Anonymous pages: 0" "Pages occupied by compressor: 0" "Swapouts: 1" >"${STAND_IN}/vm_stat"
  stand_in_iostat 1 "${2:-40}"
  stand_in_iostat 9 $(printf "${2:-40} %.0s" {1..9})
  set_heat "${3:-0}"
}

@test "with clear room as many heavy commands as the setting says start beyond the fixed number, and a missing or broken setting starts none" {
  local row name limits running want n
  make_machine 5
  set_load 10
  for row in "missing||1|75" "none|extra_heavy_slots = 0|1|75" "one|extra_heavy_slots = 1|2|75" "three|extra_heavy_slots = 3|4|75" \
    "as many as there is room for|extra_heavy_slots = \"room\"|5|0" "beside a set number|heavy_slots = 2;extra_heavy_slots = 1|3|75" \
    "another word|extra_heavy_slots = \"rooms\"|1|75" "below none|extra_heavy_slots = -1|1|75" "a fraction|extra_heavy_slots = 1.5|1|75" \
    "empty|extra_heavy_slots = \"\"|1|75" "past the last|extra_heavy_slots = 1000|1|75"; do
    IFS='|' read -r name limits running want <<<"${row}"
    set_limits "${limits//;/$'\n'}"
    export GA_DATA_ROOT="${BASE}/root.${name// /-}"
    for ((n = 1; n <= running; n++)); do
      start_heavy || { echo "${name}: no slot ${n}"; return 1; }
    done
    run "${HEAVY}" run --max-wait 0 heavy -- true
    [ "${status}" -eq "${want}" ] || { echo "${name}, one more: ${status}: ${output}"; return 1; }
  done
}

@test "an extra slot needs a free machine, all its readings and free memory: 40 percent for the first, 50 for every further one" {
  local row name running memory share heat away want count=0 slots=()
  local rows=(
    "the first, over its limit|1|59|40|0||0" "the first, at its limit|1|60|40|0||0" "the first, under its limit|1|61|40|0||75"
    "busy|1|10|70|0||75" "processor full|1|10|95|0||75" "strained|1|10|40|1||75" "over the limit|1|10|40|2||75"
    "no processor reading|1|10|40|0|iostat.1.failed|75" "no memory reading|1|10|40|0|vm_stat.failed|75"
    "no heat reading|1|10|40|0|heat.failed|75" "no reading at all|1|10|40|0|platform.failed|75"
    "a system that has no heat sign|1|10|40|0|heat.absent|0"
    "the second, over its limit|2|49|40|0||0" "the second, at its limit|2|50|40|0||0" "the second, under its limit|2|51|40|0||75"
    "the third, at its limit|3|50|40|0||0" "the third, under its limit|3|51|40|0||75"
  )
  make_machine 5
  set_limits 'extra_heavy_slots = "room"'
  for row in "${rows[@]}"; do
    IFS='|' read -r name running memory share heat away want <<<"${row}"
    set_load 10
    for ((; count < running; count++)); do
      start_heavy || { echo "${name}: ${count} running"; return 1; }
      slots+=("${SLOT_PID}")
    done
    set_load "${memory}" "${share}" "${heat}"
    [ -z "${away}" ] || mv "${STAND_IN}/${away%.*}" "${STAND_IN}/${away}"
    run "${HEAVY}" run --max-wait 0 heavy -- true
    [ "${status}" -eq "${want}" ] || { echo "${name}: ${status}: ${output}"; return 1; }
    [ -z "${away}" ] || mv "${STAND_IN}/${away}" "${STAND_IN}/${away%.*}"
  done
  # which one it is goes by the extra commands that run, not by the number of the free slot
  kill -9 "${slots[1]}" && until_true is_gone "${slots[1]}" || return 1
  set_load 55
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 75 ] || { echo "the second, under its limit, with the lowest extra slot free: ${status}: ${output}"; return 1; }
}

@test "a fixed slot that comes free beside a running extra one needs no clear room" {
  local fixed
  make_machine 5
  set_limits 'extra_heavy_slots = 1'
  set_load 10
  start_heavy && fixed="${SLOT_PID}" && start_heavy || return 1
  kill -9 "${fixed}"
  until_true is_gone "${fixed}" || return 1
  set_load 72 70
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 0 ] || { echo "on a busy machine: ${status}: ${output}"; return 1; }
  mv "${STAND_IN}/platform" "${BASE}/"
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 0 ] || { echo "without a reading: ${status}: ${output}"; return 1; }
}

@test "calls that wait for a slot get an extra one once there is clear room, the first in the line first" {
  make_machine 5
  set_limits 'extra_heavy_slots = 1'
  start_heavy || return 1
  set_load 10 40 1
  join_from "${BASE}" "${HEAVY}" heavy first && join_from "${BASE}" "${HEAVY}" heavy second && raise "${STARTED_PID}" 1000 || return 1
  set_heat 0
  until_true bash -c '[ "$(grep -c . "$1" 2>/dev/null)" = 2 ]' _ "${BASE}/log" || return 1
  [ "$(tr '\n' ' ' <"${BASE}/log")" = "second first " ] || { cat "${BASE}/log"; return 1; }
}

@test "a reading gives no extra slot when another heavy command started after it began, whichever slot that one took" {
  local taken reader entry rc fixed=""
  make_machine 5
  set_limits 'extra_heavy_slots = "room"'
  set_load 10
  export -f until_true
  # the first reading in each folder READING lasts until the test ends it
  on_reading 'if mkdir "${READING}" 2>/dev/null; then until_true test -e "${READING}/over"; fi'
  # the slot the other call takes, in this order: nothing runs at first, and in the last round the fixed slot comes free
  for taken in "the fixed slot" "an extra slot" "the freed fixed slot"; do
    export READING="${BASE}/reading.${taken// /-}"
    start "${HEAVY}" run --max-wait 0 heavy -- touch "${BASE}/ran"
    reader="${STARTED_PID}" rc=0
    until_true test -d "${READING}" || return 1
    # without a sign of life the reading call stands before nobody
    entry="$(find "${LINE}/entries" -name '[0-9]*')"
    sed 's/^sign=.*/sign=1000/' "${entry}" >"${BASE}/entry" && mv "${BASE}/entry" "${entry}"
    if [ "${taken}" = "the freed fixed slot" ]; then kill -9 "${fixed}" && until_true is_gone "${fixed}" || return 1; fi
    start_heavy || { echo "${taken}: no turn for another call during the reading"; return 1; }
    fixed="${fixed:-${SLOT_PID}}"
    touch "${READING}/over"
    wait "${reader}" || rc=$?
    [ "${rc}" -eq 75 ] && [ ! -e "${BASE}/ran" ] || { echo "beside ${taken}: ${rc}: $(cat "${BASE}/started.out")"; return 1; }
  done
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 0 ] || { echo "a reading of its own: ${status}: ${output}"; return 1; }
}

@test "a fixed slot that a changed setting makes an extra one during the reading is not given on that reading" {
  make_machine 5
  set_limits 'heavy_slots = 2'
  start_heavy || return 1
  printf '[load_limit]\nheavy_slots = 1\nextra_heavy_slots = 1\n' >"${BASE}/changed"
  export CHANGED="${BASE}/changed" SETTINGS="${ATRIUM_CONFIG_TOML}"
  on_reading 'mv "${CHANGED}" "${SETTINGS}"'
  run "${HEAVY}" run --max-wait 0 heavy -- true
  [ "${status}" -eq 75 ] && [ ! -e "${CHANGED}" ] || { echo "${status}: ${output}"; return 1; }
}

@test "a call that waits for an extra slot waits on when the machine cannot be read any more" {
  make_machine 5
  set_limits 'extra_heavy_slots = 1'
  start_heavy || return 1
  set_load 10 40 1
  export LIBRARY="${STAND_IN_TREE}/hooks/lib/machine-state.sh"
  on_reading 'mv "${LIBRARY}" "${LIBRARY}.away"'
  run "${HEAVY}" run --max-wait 4 heavy -- true
  [ "${status}" -eq 75 ] && [ ! -e "${LIBRARY}" ] || { echo "${status}: ${output}"; return 1; }
}

# ── a process by its number ──

# Runs the by-number form with the arguments behind $3 and checks its exit status $1 and its whole output $2.
check_pid_answer() {
  local want_status="$1" want_output="$2"
  shift 2
  run "$@"
  [ "${status}" -eq "${want_status}" ] && [ "${output}" = "${want_output}" ] || { echo "${status}: ${output}"; return 1; }
}

@test "a process asked for by its number is running until it ends, and one not collected has ended" {
  local running parent child
  start env -i /bin/sleep 120
  running="${STARTED_PID}"
  check_pid_answer 1 $'pid='"${running}"$'\nstate=running' "${CMD}" pid "${running}" || return 1
  kill -9 "${running}"
  until_true is_gone "${running}" || return 1
  check_pid_answer 0 $'pid='"${running}"$'\nstate=ended' "${CMD}" pid "${running}" || return 1

  start env -i "$(command -v python3)" -I -S -c 'import os, sys, time
child = os.spawnv(os.P_NOWAIT, "/bin/sleep", ["sleep", "0"])
open(sys.argv[1] + ".tmp", "w").write(str(child))
os.rename(sys.argv[1] + ".tmp", sys.argv[1])
time.sleep(120)' "${BASE}/child.pid"
  until_true test -s "${BASE}/child.pid" || return 1
  child="$(cat "${BASE}/child.pid")"
  until_true bash -c '[[ "$(ps -o stat= -p "$1")" == *Z* ]]' _ "${child}" || return 1
  check_pid_answer 0 $'pid='"${child}"$'\nstate=ended' "${CMD}" pid "${child}"
}

@test "another user's process is running, a number nobody has is ended, and neither needs the line's folder" {
  [ "$(id -u)" -ne 0 ] || skip "process 1 is the user's own"
  export GA_DATA_ROOT=relative/root
  check_pid_answer 1 $'pid=1\nstate=running' "${CMD}" pid 1 || return 1
  check_pid_answer 0 $'pid=999999999\nstate=ended' "${CMD}" pid 999999999
}

@test "with a process table that cannot be read a process is unknown, asked for or waited for" {
  make_tool ps 'echo raw-error >&2; exit 1'
  export PATH="${BASE}/bin:${PATH}"
  check_pid_answer 69 $'pid=1\nstate=unknown' "${CMD}" pid 1 || return 1
  run "${CMD}" pid --max-wait 60 1
  [ "${status}" -eq 69 ] && [[ "${output}" =~ ^pid=1$'\n'state=unknown$'\n'waited=[0-9]+$ ]] || { echo "${status}: ${output}"; return 1; }
}

@test "what is no single process number is refused and not repeated" {
  local row name
  local -a words rows=(
    "nothing|" "a word|hidden-word" "zero|0" "a leading zero|0123" "a sign|-5" "a fraction|1.5" "a blank inside|12 34"
    "a line break inside|12"$'\n'"34" "too long a number|1234567890" "a search text|^sleep"
  )
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    run "${CMD}" pid "${row#*|}"
    [ "${status}" -eq 64 ] && [ "${#lines[@]}" -eq 1 ] || { echo "accepted: ${name}: ${status}: ${output}"; return 1; }
    [ -z "${row#*|}" ] || [[ "${output}" != *"${row#*|}"* ]] || { echo "repeated: ${name}: ${output}"; return 1; }
  done
  for row in 1 999999999; do
    run "${CMD}" pid "${row}"
    [ "${status}" -ne 64 ] || { echo "refused: ${row}: ${output}"; return 1; }
  done
  rows=(
    "no argument|" "two numbers|41 42" "a limit alone|--max-wait 5" "a limit in words|--max-wait soon 41"
    "an option of the locks|--session s1 41"
  )
  for row in "${rows[@]}"; do
    IFS=' ' read -r -a words <<<"${row#*|}"
    run "${CMD}" pid ${words[@]+"${words[@]}"}
    [ "${status}" -eq 64 ] || { echo "accepted: ${row%%|*}: ${status}: ${output}"; return 1; }
  done
}

@test "a wait for a process returns once it ends and says how long it waited" {
  local child waiter
  start env -i /bin/sleep 120
  child="${STARTED_PID}"
  # the child ends only after a look that still found it
  make_tool ps 'table="$('"$(command -v ps)"' "$@")"; printf "%s\n" "${table}"; : >"${LOOKED}"'
  PATH="${BASE}/bin:${PATH}" LOOKED="${BASE}/looked" "${CMD}" pid --max-wait 60 "${child}" >"${BASE}/wait.out" 2>&1 3>&- &
  waiter=$!
  STARTED+=("${waiter}")
  until_true test -e "${BASE}/looked" || return 1
  kill -9 "${child}"
  status=0
  wait "${waiter}" || status=$?
  output="$(cat "${BASE}/wait.out")"
  [ "${status}" -eq 0 ] && [[ "${output}" =~ ^pid=${child}$'\n'state=ended$'\n'waited=[1-9][0-9]*$ ]] || { echo "${status}: ${output}"; return 1; }
}

@test "a wait for a process ends at its limit with a status of its own, and the process runs on" {
  start env -i /bin/sleep 120
  check_pid_answer 75 $'pid='"${STARTED_PID}"$'\nstate=running\nwaited=limit reached' "${CMD}" pid --max-wait 1 "${STARTED_PID}" || return 1
  check_pid_answer 75 $'pid='"${STARTED_PID}"$'\nstate=running\nwaited=limit reached' "${CMD}" pid --max-wait 0 "${STARTED_PID}" || return 1
  ! is_gone "${STARTED_PID}"
}

@test "a wait of one second for a process looks again after it, however long its first look took, and with 0 it looks once" {
  local limit looks
  start env -i /bin/sleep 120
  # the first look of a call at the process table lasts a second
  make_tool ps '[ -e "${LOOKED}" ] || sleep 1; echo look >>"${LOOKED}"; exec '"$(command -v ps)"' "$@"'
  for limit in 1 0; do
    check_pid_answer 75 $'pid='"${STARTED_PID}"$'\nstate=running\nwaited=limit reached' \
      env PATH="${BASE}/bin:${PATH}" LOOKED="${BASE}/looked.${limit}" "${CMD}" pid --max-wait "${limit}" "${STARTED_PID}" || return 1
    looks="$(grep -c look "${BASE}/looked.${limit}")"
    [ "${looks}" -eq $((limit + 1)) ] || { echo "limit ${limit}: looks ${looks}"; return 1; }
  done
}

@test "a number that belongs to another process by the end of a wait has ended" {
  copy_command
  # each look finds the number with a later start
  printf '%s\n' 'line_process_set_exact_start() { printf . >>"${LOOKS}"; _GA_LINE_PROCESS_START="$(wc -c <"${LOOKS}")"; }' \
    >>"${TREE}/hooks/lib/line-process.sh"
  start env -i /bin/sleep 120
  run env LOOKS="${BASE}/looks" "${TREE}/scripts/ga-wait.sh" pid --max-wait 30 "${STARTED_PID}"
  [ "${status}" -eq 0 ] && [[ "${output}" == *"state=ended"* ]] || { echo "${status}: ${output}"; return 1; }
}

@test "the by-number form reads a process's state and start alone and shows nothing of it" {
  : >"${BASE}/hidden-argument"
  start env -i HIDDEN=hidden-value /usr/bin/tail -f "${BASE}/hidden-argument"
  make_tool ps 'printf "%s\n" "$@" >>"${ASKED}"; exec '"$(command -v ps)"' "$@"'
  check_pid_answer 1 $'pid='"${STARTED_PID}"$'\nstate=running' \
    env PATH="${BASE}/bin:${PATH}" ASKED="${BASE}/asked" "${CMD}" pid "${STARTED_PID}" || return 1
  [ -s "${BASE}/asked" ] && ! grep -vxE -e '-A|-o|(pid|stat|lstart)=' "${BASE}/asked"
}
