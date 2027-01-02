#!/usr/bin/env bats
# prune-worktrees.bats — the worktree close-out: a linked worktree is removed only under --apply and
# only when all five parts pass; every other worktree is kept with its failing part named.
# Scratch repositories only, under one bare mktemp -d; the lock and live-agent stores are sandboxed per test.

PRUNE_SH="${BATS_TEST_DIRNAME}/../prune-worktrees.sh"
LOCK_LIB="${BATS_TEST_DIRNAME}/../../hooks/lib/worktree-lock.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=../../hooks/test/lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/../../hooks/test/lib/machine-stand-in.bash"

setup() {
  PW_TMP="$(mktemp -d)"
  # Canonical spelling (/private/var on macOS) — the one git and lsof report.
  PW_TMP="$(cd -P -- "${PW_TMP}" && pwd -P)"
  REPO="${PW_TMP}/repo"
  export WORKTREE_LOCK_DIR="${PW_TMP}/locks"
  export GA_DATA_ROOT="${PW_TMP}/ga"
  LIVE_DIR="${GA_DATA_ROOT}/data/live-children"
  unset WORKTREE_LOCK_TTL_SECS
  stand_in_process_list
  STARTED_PIDS=()
  # A shell that waits for input for good, with no child of its own.
  mkfifo "${PW_TMP}/silent"
  WAITING_SHELL=(bash -c 'read -r _ <"$1"' _ "${PW_TMP}/silent")
  git init -q -b main "${REPO}"
  printf 'build/\n' >"${REPO}/.gitignore"
  printf 'one\n' >"${REPO}/tracked.txt"
  git -C "${REPO}" add .gitignore tracked.txt
  repo_commit "${REPO}" init
}

teardown() {
  local pid
  for pid in "${STARTED_PIDS[@]:-}"; do
    [[ -n "${pid}" ]] && kill -KILL "${pid}" 2>/dev/null
  done
  true
  if ga_guard_path "${PW_TMP:-}"; then rm -rf -- "${PW_TMP:?}"; fi
}

repo_commit() {
  git -C "${1}" -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m "${2}"
}

# Linked worktree on its own branch at main's tip, so it starts contained and clean.
add_worktree() {
  git -C "${REPO}" worktree add -q -b "${1}" "${PW_TMP}/${1}"
  printf '%s\n' "${PW_TMP}/${1}"
}

# A writer lock stamped the way the PreToolUse arm stamps it, under the sandboxed store.
hold_lock() {
  (
    # shellcheck source=/dev/null
    source "${LOCK_LIB}"
    worktree_lock_dir_for "${1}"
    mkdir -p -- "${worktree_lock_dir_out}"
    printf 'agent-live\n' >"${worktree_lock_dir_out}/holder"
    printf '%s\n' "${worktree_lock_dir_out}"
  )
}

# Starts a process whose cwd is $1; $2 = the command. Returns once lsof sees the cwd.
start_inside() {
  local wt="${1}" pid tries=0
  shift
  (cd -- "${wt}" && exec "$@") </dev/null >/dev/null 2>&1 3>&- &
  pid=$!
  STARTED_PIDS+=("${pid}")
  until [[ "$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null)" == *"n${wt}"* ]]; do
    tries=$((tries + 1))
    ((tries < 50)) || { echo "process ${pid} never reached ${wt}"; return 1; }
    sleep 0.1
  done
  INSIDE_PID="${pid}"
}

# Starts $2... with its cwd in $1 as the child of a stand-in Claude session process, the way an agent's
# Bash call runs; a symlink keeps the name `claude` in its argv. Sets INSIDE_PID.
start_under_session() {
  local wt="${1}"
  shift
  make_session_launcher
  "${PW_TMP}/bin/claude" -c '(cd -- "$1" && shift 2 && exec "$@") & printf "%s\n" "$!" >"$2"; wait' \
    _ "${wt}" "${PW_TMP}/child.pid" "$@" </dev/null >/dev/null 2>&1 3>&- &
  STARTED_PIDS+=("$!")
  wait_for_child_inside "${wt}"
}

make_session_launcher() {
  mkdir -p "${PW_TMP}/bin"
  ln -sf "$(command -v bash)" "${PW_TMP}/bin/claude"
}

# Runs prune --apply on $1 from a stand-in Claude session that also holds $2... with its cwd in $1, so the
# process inside runs under the caller's own session; child.pid names that process.
prune_in_own_session() {
  local wt="${1}"
  shift
  make_session_launcher
  "${PW_TMP}/bin/claude" -c '
    (cd -- "$1" && shift 3 && exec "$@") </dev/null >/dev/null 2>&1 3>&- &
    printf "%s\n" "$!" >"$2"
    tries=0
    until [[ "$(lsof -a -p "$!" -d cwd -Fn 2>/dev/null)" == *"n$1"* ]]; do
      tries=$((tries + 1))
      ((tries < 50)) || exit 99
      sleep 0.1
    done
    bash "$3" --apply "$1"
    exit "$?"' _ "${wt}" "${PW_TMP}/child.pid" "${PRUNE_SH}" "$@"
}

# Starts $2... with its cwd in $1 detached from every session: its parent exits, so it is reparented.
start_detached_inside() {
  local wt="${1}"
  shift
  (
    (cd -- "${wt}" && exec "$@") </dev/null >/dev/null 2>&1 3>&- &
    printf '%s\n' "$!" >"${PW_TMP}/child.pid"
  )
  wait_for_child_inside "${wt}"
}

wait_for_child_inside() {
  local tries=0
  INSIDE_PID=""
  until [[ -n "${INSIDE_PID}" && "$(lsof -a -p "${INSIDE_PID}" -d cwd -Fn 2>/dev/null)" == *"n${1}"* ]]; do
    tries=$((tries + 1))
    ((tries < 50)) || { echo "no child reached ${1}"; return 1; }
    sleep 0.1
    [[ -s "${PW_TMP}/child.pid" ]] && INSIDE_PID="$(<"${PW_TMP}/child.pid")"
  done
  STARTED_PIDS+=("${INSIDE_PID}")
  rm -- "${PW_TMP}/child.pid"
}

# A live-child marker as agent-tracker.sh's SubagentStart arm writes it.
mark_live_agent() {
  mkdir -p "${LIVE_DIR}"
  : >"${LIVE_DIR}/${1}"
  printf '%s\n' "${LIVE_DIR}/${1}"
}

# Puts a ps in front of the real one for every test: the list of all processes is made up, process 1 and the shell
# under test, so no row depends on what else the machine runs or on its ps reading a table that changes meanwhile.
# A question about one process goes to the real ps. The rows fit one request: any other for all processes fails.
stand_in_process_list() {
  mkdir -p "${PW_TMP}/host"
  cat >"${PW_TMP}/host/ps" <<SHIM
#!/usr/bin/env bash
[[ "\$1" == -A ]] || exec "$(command -v ps)" "\$@"
if [[ "\$*" != '-A -o pid= -o ppid= -o ruid= -o ruser=' ]]; then
  echo "stand-in ps: no rows for the request \$*" >&2
  exit 2
fi
printf '%s\n' '1 0 0 root' '$$ 1 ${UID} owner'
SHIM
  chmod +x "${PW_TMP}/host/ps"
  export PATH="${PW_TMP}/host:${PATH}"
}

# Puts a ps and an lsof in front of the real ones: the process list also holds the rows of foreign.ps (number,
# parent, real user number, account), and foreign.lsof answers a cwd question about FOREIGN_PID; empty = the
# silence and status 1 lsof gives for a cwd it may not read.
stand_in_foreign_processes() {
  FOREIGN_PID=99999999
  mkdir -p "${PW_TMP}/shim"
  cat >"${PW_TMP}/shim/ps" <<SHIM
#!/usr/bin/env bash
"$(command -v ps)" "\$@" || exit
[[ "\$*" != *ruid=* ]] || cat -- "${PW_TMP}/foreign.ps"
SHIM
  cat >"${PW_TMP}/shim/lsof" <<SHIM
#!/usr/bin/env bash
[[ "\$*" == *"-p ${FOREIGN_PID} "* ]] || exec "$(command -v lsof)" "\$@"
grep . "${PW_TMP}/foreign.lsof"
SHIM
  chmod +x "${PW_TMP}/shim/ps" "${PW_TMP}/shim/lsof"
}

is_registered() {
  [[ "$(git -C "${REPO}" worktree list --porcelain)" == *"worktree ${1}"$'\n'* ]]
}

@test "without --apply a passing worktree is only listed as removable" {
  local wt
  wt="$(add_worktree feat)"

  run bash "${PRUNE_SH}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"would remove: ${wt}"* ]] || { echo "not listed: ${output}"; return 1; }
  [ -d "${wt}" ] || { echo "dry run removed the directory"; return 1; }
  is_registered "${wt}" || { echo "dry run unregistered the worktree"; return 1; }
}

@test "a passing dry run prints no ERROR line for the checks it handled" {
  local wt
  wt="$(add_worktree feat)"

  run bash "${PRUNE_SH}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ $'\n'"${output}" != *$'\n'ERROR* ]] || { echo "ERROR line on a passing run: ${output}"; return 1; }
}

@test "--apply removes a passing worktree with its ignored build output and keeps its branch" {
  local wt
  wt="$(add_worktree feat)"
  mkdir -p "${wt}/build"
  printf 'artifact\n' >"${wt}/build/out.bin"

  run bash "${PRUNE_SH}" --apply "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"removed: ${wt}"* ]] || { echo "not reported removed: ${output}"; return 1; }
  [ ! -e "${wt}" ] || { echo "directory survived: ${output}"; return 1; }
  ! is_registered "${wt}" || { echo "still registered: ${output}"; return 1; }
  git -C "${REPO}" rev-parse --verify -q refs/heads/feat >/dev/null || { echo "branch deleted"; return 1; }
}

@test "--apply keeps each worktree that fails a safe-test part, names that part and leaves its shell alone" {
  local -a rows=(
    'unmerged|contained: fail'
    'dirty|clean: fail'
    'untracked|clean: fail'
    'locked|lock: fail (live writer lock held by agent-live)'
  )
  local entry row reason wt
  for entry in "${rows[@]}"; do
    IFS='|' read -r row reason <<<"${entry}"
    wt="$(add_worktree "${row}")"
    case "${row}" in
      unmerged) repo_commit "${wt}" "work not in main" ;;
      dirty) printf 'two\n' >>"${wt}/tracked.txt" ;;
      untracked) printf 'new\n' >"${wt}/new.txt" ;;
      locked) hold_lock "${wt}" >/dev/null ;;
    esac
    start_detached_inside "${wt}" "${WAITING_SHELL[@]}" || { echo "${row}: not started"; return 1; }

    run bash "${PRUNE_SH}" --apply "${wt}"
    [ "${status}" -eq 0 ] || { echo "${row}: exit ${status}: ${output}"; return 1; }

    kill -0 "${INSIDE_PID}" || { echo "${row}: shell ended: ${output}"; return 1; }
    [[ "${output}" == *"kept: ${wt} — ${reason}"* ]] || { echo "${row}: reason missing: ${output}"; return 1; }
    [[ "${output}" != *"pid=${INSIDE_PID}"* ]] || { echo "${row}: processes looked at: ${output}"; return 1; }
    [ -d "${wt}" ] || { echo "${row}: removed: ${output}"; return 1; }
  done
}

@test "a run leaves the git index of a live-locked worktree untouched" {
  local wt index before
  wt="$(add_worktree feat)"
  index="$(git -C "${wt}" rev-parse --git-path index)"
  hold_lock "${wt}" >/dev/null
  # Stale index entry: a git status free to take the index lock would rewrite the file.
  touch -t 202001010000 "${wt}/tracked.txt"
  before="$(cksum <"${index}")"

  run bash "${PRUNE_SH}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"kept: ${wt} — lock: fail"* ]] || { echo "not kept by the lock alone: ${output}"; return 1; }
  [[ "$(cksum <"${index}")" == "${before}" ]] || { echo "index rewritten: ${output}"; return 1; }
}

@test "a lock aged past its TTL does not hold the worktree" {
  local wt lock
  wt="$(add_worktree feat)"
  lock="$(hold_lock "${wt}")"
  touch -t 202001010000 "${lock}"
  export WORKTREE_LOCK_TTL_SECS=60

  run bash "${PRUNE_SH}" --apply "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"removed: ${wt}"* ]] || { echo "stale lock kept it: ${output}"; return 1; }
}

@test "without --apply a process inside is listed, left running, and keeps the worktree" {
  local wt
  wt="$(add_worktree feat)"
  start_inside "${wt}" sleep 300

  run bash "${PRUNE_SH}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"processes: fail"*"pid=${INSIDE_PID} "* ]] || { echo "not listed: ${output}"; return 1; }
  [[ "${output}" == *"kept: ${wt}"* ]] || { echo "not kept: ${output}"; return 1; }
  kill -0 "${INSIDE_PID}" || { echo "dry run stopped the process"; return 1; }
}

@test "--apply ends no shell inside a passing worktree and keeps it, naming the program, whoever started it" {
  local -a rows=(
    'live agent, shell under the caller own session|live|own|agents: fail (pid='
    'agent marker past its TTL, shell under the caller own session|stale|own|processes: fail (1 inside: pid='
    'live agent, shell whose parent is gone|live|none|processes: fail (1 inside: pid='
    'agent marker past its TTL, shell under another session|stale|other|agents: fail (pid='
    'live agent, shell under another session|live|other|agents: fail (pid='
  )
  local row name agent session part wt marker n=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name agent session part <<<"${row}"
    n=$((n + 1))
    marker="$(mark_live_agent "agent-${n}")"
    [[ "${agent}" == live ]] || touch -t 202001010000 "${marker}"
    wt="$(add_worktree "row${n}")"
    case "${session}" in
      own)
        run prune_in_own_session "${wt}" "${WAITING_SHELL[@]}"
        [[ -s "${PW_TMP}/child.pid" ]] || { echo "${name}: not started: ${output}"; return 1; }
        INSIDE_PID="$(<"${PW_TMP}/child.pid")"
        STARTED_PIDS+=("${INSIDE_PID}")
        rm -- "${PW_TMP}/child.pid"
        ;;
      other)
        start_under_session "${wt}" "${WAITING_SHELL[@]}" || { echo "${name}: not started"; return 1; }
        run bash "${PRUNE_SH}" --apply "${wt}"
        ;;
      none)
        start_detached_inside "${wt}" "${WAITING_SHELL[@]}" || { echo "${name}: not started"; return 1; }
        run bash "${PRUNE_SH}" --apply "${wt}"
        ;;
    esac
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    kill -0 "${INSIDE_PID}" || { echo "${name}: shell ended: ${output}"; return 1; }
    [[ "${output}" == *"kept: ${wt} — ${part}${INSIDE_PID} "*"cmd=bash cwd=${wt}"* ]] \
      || { echo "${name}: part or program not named: ${output}"; return 1; }
    [ -d "${wt}" ] || { echo "${name}: removed: ${output}"; return 1; }
    rm -- "${marker}"
  done
}

@test "--apply keeps a worktree while a program this account started runs under another account in a folder it cannot read" {
  local row name rows cwd count named wt n=0
  stand_in_foreign_processes
  local -a table=(
    "started by this account|${FOREIGN_PID} $$ 4242421 dbowner||1|pid=${FOREIGN_PID} account=dbowner"
    "started by one that was|${FOREIGN_PID} $$ 4242421 dbowner\n99999998 ${FOREIGN_PID} 4242422 worker||2|pid=${FOREIGN_PID} account=dbowner pid=99999998 account=worker"
    "lsof names the refusal in place of the folder|${FOREIGN_PID} $$ 4242421 dbowner|p${FOREIGN_PID}\nfcwd\nn/proc/${FOREIGN_PID}/cwd (readlink: Permission denied)|1|pid=${FOREIGN_PID} account=dbowner"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name rows cwd count named <<<"${row}"
    n=$((n + 1))
    wt="$(add_worktree "row${n}")"
    printf '%b\n' "${rows}" >"${PW_TMP}/foreign.ps"
    printf '%b\n' "${cwd}" >"${PW_TMP}/foreign.lsof"

    PATH="${PW_TMP}/shim:${PATH}" run bash "${PRUNE_SH}" --apply "${wt}"
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    [ -d "${wt}" ] || { echo "${name}: removed: ${output}"; return 1; }
    [[ "${output}" == *"kept: ${wt} — processes: fail (cannot read the folder of ${count} process(es) this account started under another account: ${named})"* ]] \
      || { echo "${name}: number or account not named: ${output}"; return 1; }
    [[ $'\n'"${output}" != *$'\n'ERROR* ]] || { echo "${name}: ERROR line for a handled answer: ${output}"; return 1; }
  done
}

@test "--apply removes a worktree beside a program of another account it can place elsewhere or did not start, and says what it cannot see" {
  local row name rows cwd wt n=0
  stand_in_foreign_processes
  local -a table=(
    "a service with no parent of this account|${FOREIGN_PID} 1 4242421 dbowner|"
    "its folder reads as another one|${FOREIGN_PID} $$ 4242421 dbowner|p${FOREIGN_PID}\nfcwd\nn/var/empty"
  )
  for row in "${table[@]}"; do
    IFS='|' read -r name rows cwd <<<"${row}"
    n=$((n + 1))
    wt="$(add_worktree "row${n}")"
    printf '%b\n' "${rows}" >"${PW_TMP}/foreign.ps"
    printf '%b\n' "${cwd}" >"${PW_TMP}/foreign.lsof"

    PATH="${PW_TMP}/shim:${PATH}" run bash "${PRUNE_SH}" --apply "${wt}"
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    [[ "${output}" == *"removed: ${wt}"* ]] || { echo "${name}: kept: ${output}"; return 1; }
    [[ "${output}" == *"processes: pass (none of this account's seen inside; another account's service, a program that detached under another account, or a setuid program would not be seen)"* ]] \
      || { echo "${name}: limit not named: ${output}"; return 1; }
  done
}

@test "--apply keeps a worktree when the process list fails or leaves out the processes of other accounts, and says why" {
  local row name answer reason wt n=0
  local -a table=(
    'the list fails|echo "ps: made-up trouble" >&2; exit 3|ps ended with status 3; ps said: ps: made-up trouble'
    'the list fails after its first rows|echo "1 0 0 root"; printf "one\ntwo\n" >&2; exit 1|ps ended with status 1; ps said: one two'
    'the list fails without a word|exit 1|ps ended with status 1; ps said: nothing'
    'only this account is listed|echo "$$ 1 ${UID} owner"|ps listed no process 1, so it hides other accounts; ps said: nothing'
    'only this account is listed, with a word on it|echo "$$ 1 ${UID} owner"; echo "ps: made-up limit" >&2|ps listed no process 1, so it hides other accounts; ps said: ps: made-up limit'
  )
  mkdir -p "${PW_TMP}/shim"
  for row in "${table[@]}"; do
    IFS='|' read -r name answer reason <<<"${row}"
    n=$((n + 1))
    wt="$(add_worktree "row${n}")"
    printf '#!/usr/bin/env bash\n[[ "$*" == *ruid=* ]] || exec "%s" "$@"\n%s\n' "$(command -v ps)" "${answer}" \
      >"${PW_TMP}/shim/ps"
    chmod +x "${PW_TMP}/shim/ps"

    PATH="${PW_TMP}/shim:${PATH}" run bash "${PRUNE_SH}" --apply "${wt}"
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    [ -d "${wt}" ] || { echo "${name}: removed: ${output}"; return 1; }
    [[ "${output}" == *"kept: ${wt} — processes: fail (cannot list the processes of other accounts (${reason}))"* ]] \
      || { echo "${name}: reason missing: ${output}"; return 1; }
    [[ $'\n'"${output}" != *$'\n'ERROR* ]] || { echo "${name}: ERROR line for a handled answer: ${output}"; return 1; }
  done
}

@test "--apply keeps a worktree when a process starts inside it after the agents check" {
  local wt
  wt="$(add_worktree feat)"
  export REAL_LSOF RACE_WT="${wt}" RACE_DIR="${PW_TMP}"
  REAL_LSOF="$(command -v lsof)"
  mkdir -p "${PW_TMP}/shim"
  # First cwd listing answered as is; only then does a process start inside.
  cat >"${PW_TMP}/shim/lsof" <<'SHIM'
#!/usr/bin/env bash
n=$(($(cat "${RACE_DIR}/lsof.calls" 2>/dev/null || printf 0) + 1))
printf '%s\n' "${n}" >"${RACE_DIR}/lsof.calls"
rc=0
"${REAL_LSOF}" "$@" || rc=$?
if ((n == 1)); then
  (cd -- "${RACE_WT}" && exec sleep 300) </dev/null >/dev/null 2>&1 3>&- &
  printf '%s\n' "$!" >"${RACE_DIR}/child.pid"
  tries=0
  until [[ "$("${REAL_LSOF}" -a -p "$!" -d cwd -Fn 2>/dev/null)" == *"n${RACE_WT}"* ]]; do
    tries=$((tries + 1))
    ((tries < 50)) || break
    sleep 0.1
  done
fi
exit "${rc}"
SHIM
  chmod +x "${PW_TMP}/shim/lsof"

  PATH="${PW_TMP}/shim:${PATH}" run bash "${PRUNE_SH}" --apply "${wt}"
  [[ -s "${PW_TMP}/child.pid" ]] || { echo "late process never started: ${output}"; return 1; }
  INSIDE_PID="$(<"${PW_TMP}/child.pid")"
  STARTED_PIDS+=("${INSIDE_PID}")
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  kill -0 "${INSIDE_PID}" || { echo "late process ended: ${output}"; return 1; }
  [[ "${output}" == *"kept: ${wt} — processes: fail (1 inside: pid=${INSIDE_PID} "* ]] \
    || { echo "reason not printed: ${output}"; return 1; }
  [ -d "${wt}" ] || { echo "removed: ${output}"; return 1; }
}

@test "an agent marker counts as live only when it is newer than the last boot" {
  local -a rows=(
    'last boot before the marker|3|1 live agent(s) recorded; no process seen inside runs under a Claude session'
    'last boot after the marker|1|no live agent recorded; no process seen inside runs under another Claude session'
    'last boot unreadable|unread|1 live agent(s) recorded; no process seen inside runs under a Claude session'
  )
  local row name hours fact wt marker
  wt="$(add_worktree feat)"
  marker="$(mark_live_agent agent-1)"
  touch -t "$(date -v -2H +%Y%m%d%H%M 2>/dev/null || date -d '2 hours ago' +%Y%m%d%H%M)" "${marker}"
  stand_in_tree
  for row in "${rows[@]}"; do
    IFS='|' read -r name hours fact <<<"${row}"
    if [[ "${hours}" == unread ]]; then
      rm -- "${STAND_IN}/sysctl"
    else
      stand_in_macos "$(($(date +%s) - hours * 3600))"
    fi

    run bash "${STAND_IN_TREE}/scripts/prune-worktrees.sh" "${wt}"
    [ "${status}" -eq 0 ] || { echo "${name}: exit ${status}: ${output}"; return 1; }

    [[ "${output}" == *"agents: pass (${fact})"* ]] || { echo "${name}: fact wrong: ${output}"; return 1; }
  done
}

@test "--apply keeps a passing worktree while the live-agent records cannot be read" {
  local wt
  wt="$(add_worktree feat)"
  mkdir -p "${LIVE_DIR}"
  chmod 000 "${LIVE_DIR}"

  run bash "${PRUNE_SH}" --apply "${wt}"
  chmod 755 "${LIVE_DIR}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"kept: ${wt} — agents: fail"* ]] || { echo "part not named: ${output}"; return 1; }
  [[ "${output}" == *"cannot read the live-agent records in ${LIVE_DIR}"* ]] || { echo "fact missing: ${output}"; return 1; }
  [ -d "${wt}" ] || { echo "removed: ${output}"; return 1; }
}

@test "the cwd listing asks lsof to avoid blocking kernel calls and to keep quiet" {
  local wt real
  wt="$(add_worktree feat)"
  real="$(command -v lsof)"
  mkdir -p "${PW_TMP}/shim"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"%s"\nexec "%s" "$@"\n' "${PW_TMP}/lsof.args" "${real}" \
    >"${PW_TMP}/shim/lsof"
  chmod +x "${PW_TMP}/shim/lsof"

  PATH="${PW_TMP}/shim:${PATH}" run bash "${PRUNE_SH}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"would remove: ${wt}"* ]] || { echo "listing changed: ${output}"; return 1; }
  [[ -s "${PW_TMP}/lsof.args" ]] || { echo "lsof never called"; return 1; }
  ! grep -v -e '-b ' "${PW_TMP}/lsof.args" | grep -q . || { echo "a call without -b: $(<"${PW_TMP}/lsof.args")"; return 1; }
  ! grep -v -e '-w ' "${PW_TMP}/lsof.args" | grep -q . || { echo "a call without -w: $(<"${PW_TMP}/lsof.args")"; return 1; }
}

@test "a worktree contained only in the --deployed commit passes the containment part" {
  local wt sha
  wt="$(add_worktree feat)"
  repo_commit "${wt}" "deployed but not merged"
  sha="$(git -C "${wt}" rev-parse HEAD)"

  run bash "${PRUNE_SH}" --apply --deployed "${sha}" "${wt}"
  [ "${status}" -eq 0 ] || { echo "exit ${status}: ${output}"; return 1; }

  [[ "${output}" == *"removed: ${wt}"* ]] || { echo "deployed leg ignored: ${output}"; return 1; }
}

@test "the main checkout is never a candidate, as an argument or under --list-all" {
  local wt
  wt="$(add_worktree feat)"

  run bash "${PRUNE_SH}" --apply "${REPO}"
  [ "${status}" -eq 3 ] || { echo "exit ${status}: ${output}"; return 1; }
  [[ "${output}" == *"refused: ${REPO}: the main checkout"* ]] || { echo "not refused: ${output}"; return 1; }
  is_registered "${REPO}" || { echo "main checkout touched"; return 1; }

  run bash -c 'cd -- "$1" && bash "$2" --list-all' _ "${REPO}" "${PRUNE_SH}"
  [ "${status}" -eq 0 ] || { echo "list exit ${status}: ${output}"; return 1; }
  [[ "${output}" == *"would remove: ${wt}"* ]] || { echo "linked worktree not listed: ${output}"; return 1; }
  [[ "${output}" != *"worktree: ${REPO}"$'\n'* ]] || { echo "main checkout listed: ${output}"; return 1; }
}

@test "--list-all refuses --apply" {
  run bash -c 'cd -- "$1" && bash "$2" --list-all --apply' _ "${REPO}" "${PRUNE_SH}"
  [ "${status}" -eq 2 ] || { echo "exit ${status}: ${output}"; return 1; }
}

@test "an argument the path guard refuses is reported and removes nothing" {
  local wt row
  wt="$(add_worktree feat)"
  # The run checks from /, so without its first slash the path still reaches this removable worktree.
  for row in "${wt#/}" / ''; do
    run bash "${PRUNE_SH}" --apply "${row}"
    [ "${status}" -eq 3 ] || { echo "row '${row}': exit ${status}: ${output}"; return 1; }
    [[ "${output}" == *"refused: "*": refused by the path guard"* ]] \
      || { echo "row '${row}': not refused by the path guard: ${output}"; return 1; }
  done
  [ -d "${wt}" ] || { echo "a refused argument removed a worktree"; return 1; }
}
