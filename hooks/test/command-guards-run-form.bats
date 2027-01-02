#!/usr/bin/env bats
# command-guards-run-form.bats — what a command guard refuses bare it refuses behind the run form of
# scripts/ga-wait.sh and as the quoted line of a shell as well: it is still the command the guard reads.
#
# Hermetic: each hook reads only stdin, with a sandbox HOME and data root and no monitor behind its port. No command
# of the tables is run.

HOOKS="${BATS_TEST_DIRNAME}/.."
RUN_FORM="scripts/ga-wait.sh run heavy -- "

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" ATRIUM_MONITOR_PORT=1
  mkdir -p "${HOME}"
  UNREAD_LOG="${GA_DATA_ROOT}/logs/shell-lines.log"
  # what starts a guard
  PARENT=(env)
  # put together here, so this file holds no text a secret scan reads as a key
  KEY="AKIA""IOSFODNN7EXAMPL2"
}

# Args: $1=guard · $2=command text
run_guard() {
  run "${PARENT[@]}" bash "${HOOKS}/${1}" <<<"$(jq -cn --arg c "${2}" '{tool_name:"Bash",tool_input:{command:$c}}')"
}

# Args: $1=guard · $2=the exit status each command must get · $3…=commands
assert_status() {
  local guard="${1}" expected="${2}" command
  shift 2
  for command in "$@"; do
    run_guard "${guard}" "${command}"
    [ "${status}" -eq "${expected}" ] \
      || { echo "${guard}, '${command//${KEY}/<key>}': exit ${status}, not ${expected}: ${output}"; return 1; }
  done
}

# The guards are run from a copy from here on, for a test that changes a library of theirs.
use_copy() {
  mkdir -p "${BATS_TEST_TMPDIR}/copy"
  cp -R "${HOOKS}" "${BATS_TEST_TMPDIR}/copy/hooks"
  HOOKS="${BATS_TEST_TMPDIR}/copy/hooks"
}

# The copy's reader of shell lines runs with the Python text on stdin in place of its own definitions of the same names.
change_reader() {
  local reader="${HOOKS}/lib/process_listing.py" definitions
  definitions="$(sed '/^if __name__ == /,$d' "${reader}")"
  printf '%s\n\n\n%s\n\n\nsys.exit(main())\n' "${definitions}" "$(cat)" >"${reader}"
}

# The last record of a failed reading names the guard and the reader's status, and nothing of the command.
# Args: $1=guard, without .sh · $2=the reader's exit status
assert_unread_record() {
  local line="" pattern="^[0-9TZ:-]+ guard=${1} status=${2}\$"
  [ ! -e "${UNREAD_LOG}" ] || line="$(tail -n 1 "${UNREAD_LOG}")"
  [[ "${line}" =~ ${pattern} ]] || { echo "${1}: the last record is '${line}'"; return 1; }
}

# Prints a text as one word of a shell line, in single and then in double quotes.
get_single_quoted() { printf "'%s'" "$(sed "s/'/'\\\\''/g" <<<"${1}")"; }
get_double_quoted() { printf '"%s"' "$(sed 's/[\\"$`]/\\&/g' <<<"${1}")"; }

# Each command gets the status bare, as the line of a shell in either kind of quotes, behind the run form, and as the
# line of a shell inside another one. Args: as assert_status
assert_status_in_shell_line() {
  local guard="${1}" expected="${2}" command single double
  shift 2
  for command in "$@"; do
    single="bash -c $(get_single_quoted "${command}")"
    double="bash -c $(get_double_quoted "${command}")"
    assert_status "${guard}" "${expected}" "${command}" "${single}" "${double}" "${RUN_FORM}${single}" \
      "${RUN_FORM}${double}" "${RUN_FORM}/bin/zsh -lc $(get_double_quoted "cd /tmp && ${single}")" || return 1
  done
}

@test "the commit guard refuses a command as the quoted line of a shell as it refuses it bare" {
  # shellcheck disable=SC2016  # literal $( ) text for the guard
  local -a commands=(
    'git checkout .'
    'git restore .'
    $'git checkout \\\n  .'
    'git -C "a b" reset --hard'
    'git -C "$(dirname "$(pwd)")" clean -fd'
    'git -C "a b" push origin x --force'
    'git -c "alias.x=status" x'
    'git --work-tree=/tmp/export checkout'
    'cd a; GIT_INDEX_FILE="" git --work-tree=/tmp/export checkout main -- .'
  )
  assert_status_in_shell_line enforce-commit-guard.sh 2 "${commands[@]}" || return 1
  # a substitution that the outer shell fills in
  # shellcheck disable=SC2016  # literal $( ) text for the guard
  assert_status enforce-commit-guard.sh 2 'bash -c "git -C $(pwd) -C \"a b\" reset --hard"'
}

@test "the dangerous-command guard refuses a command as the quoted line of a shell as it refuses it bare" {
  # shellcheck disable=SC2016  # literal $HOME text for the guard
  local -a commands=(
    'rm -rf .'         # GA-RM[not-executed]: hook payload on stdin, never run
    'rm -rf "./"'      # GA-RM[not-executed]: hook payload on stdin, never run
    "rm -rf '/'"       # GA-RM[not-executed]: hook payload on stdin, never run
    'rm -rf "$HOME"'   # GA-RM[not-executed]: hook payload on stdin, never run
    'rm -rf "../docs"' # GA-RM[not-executed]: hook payload on stdin, never run
    $'rm -rf \\\n  ~'  # GA-RM[not-executed]: hook payload on stdin, never run
    $'mkfs \\\n  /dev/sdb'
    'ps aux'
  )
  assert_status_in_shell_line block-dangerous-commands.sh 2 "${commands[@]}" || return 1
  # a value that the outer shell fills in
  # shellcheck disable=SC2016  # literal ${HOME} text for the guard
  assert_status block-dangerous-commands.sh 2 'bash -c "rm -rf \"${HOME%/}\""' # GA-RM[not-executed]: hook payload, never run
}

@test "the owner guard refuses a command as the quoted line of a shell as it refuses it bare" {
  # shellcheck disable=SC2016  # literal $BASE text for the guard
  local -a commands=(
    "'http' POST :4823/api/queue/owner/items/1/answer"
    '\http :4823/api/queue/owner/items'
    'env A=1 /opt/homebrew/bin/http --session "a;b" PUT "$BASE/api/model-config" a=b'
    "python3 -c 'requests.post(u, headers={\"Origin\": f\"http://127.0.0.1:{p}\"})'"
    'curl -s http://127.0.0.1:4823/api/queue/owner/items'
  )
  assert_status_in_shell_line block-owner-impersonation.sh 2 "${commands[@]}"
}

@test "the secret scan refuses a command as the quoted line of a shell as it refuses it bare" {
  local -a commands=(
    "printf KEY=${KEY} >> .env"
    "printf KEY=${KEY} | tee .env"
    "printf KEY=${KEY} | install /dev/stdin .env"
    "printf KEY=${KEY} | ed .env"
    "sed -i s/x/${KEY}/ .env"
    "cp <(printf KEY=${KEY}) .env"
    "python3 -c 'open(\".env\",\"w\").write(\"${KEY}\")'"
  )
  assert_status_in_shell_line validate-secret-scan.sh 2 "${commands[@]}"
}

@test "a command a guard lets through bare passes as the quoted line of a shell" {
  assert_status_in_shell_line enforce-commit-guard.sh 0 \
    'git commit -m "say git checkout . is blocked"' 'git checkout ./file.txt && git status' || return 1
  # GA-RM[not-executed]: hook payload on stdin, only pattern-matched by the hook and never run
  assert_status_in_shell_line block-dangerous-commands.sh 0 'rm -rf build && ls' || return 1
  assert_status_in_shell_line block-owner-impersonation.sh 0 'curl -s http://127.0.0.1:4823/api/agents | sort' || return 1
  assert_status_in_shell_line validate-secret-scan.sh 0 'echo hello > .env' "printf KEY=${KEY} > out.log" || return 1
  [ ! -e "${UNREAD_LOG}" ] || { echo "recorded as unread: $(cat "${UNREAD_LOG}")"; return 1; }
}

@test "a guard reads the text that a command hands to a shell behind another program" {
  local row guard command single double
  # shellcheck disable=SC2016  # literal $( ) text for the guard
  local -a rows=(
    "enforce-commit-guard.sh|git checkout ."
    "block-dangerous-commands.sh|rm -rf ." # GA-RM[not-executed]: hook payload on stdin, never run
    "block-dangerous-commands.sh|ps aux"
    "block-owner-impersonation.sh|'http' POST :4823/api/queue/owner/items/1/answer"
    "validate-secret-scan.sh|printf KEY=${KEY} | install /dev/stdin .env"
  )
  for row in "${rows[@]}"; do
    guard="${row%%|*}" command="${row#*|}"
    single="$(get_single_quoted "${command}")"
    double="$(get_double_quoted "${command}")"
    assert_status "${guard}" 2 \
      "stdbuf -o0 bash -c ${single}" \
      "caffeinate -i /bin/zsh -lc ${double}" \
      "docker exec -it web sh -ec ${single}" \
      "find . -maxdepth 0 -exec bash -c ${double} \\;" \
      "find . -exec bash -c true \\; -exec bash -c ${double} \\;" \
      "script -q /dev/null bash -c -- ${single}" \
      "flock -n /tmp/lock -c ${single}" \
      "flock -n /tmp/lock sh -ce ${single}" \
      "su me -c ${double}" \
      "su --command=${single} me" \
      "ssh -p 22 host ${single}" \
      "sudo ssh host -v ${double}" \
      "ssh host bash <<< ${single}" \
      "env -i -S $(get_double_quoted "bash -c ${double}")" \
      "env --split-string='bash -c' ${single}" \
      "env -S bash -c ${double}" \
      "env -S 'stdbuf -o0' watch ${single}" \
      "bash -c $(get_double_quoted "stdbuf -o0 sh -c ${single}")" || return 1
  done
}

@test "a program behind another one that gets no text to run passes" {
  # a text that the guard refuses as a shell line, at a place where no shell gets it
  assert_status enforce-commit-guard.sh 0 \
    "docker exec web bash --norc 'git checkout .'" \
    "su -l 'git checkout .'" \
    "flock -n 'git checkout .' make" \
    "ssh -i key 'git checkout .'" \
    "env -C 'bash -c \"git checkout .\"' make" || return 1
  [ ! -e "${UNREAD_LOG}" ] || { echo "recorded as unread: $(cat "${UNREAD_LOG}")"; return 1; }
}

@test "a last backslash, of a shell line or of the typed command, leaves each shell line one of its own" {
  local row guard command single double
  local -a rows=(
    "enforce-commit-guard.sh|git checkout ."
    "block-dangerous-commands.sh|rm -rf ." # GA-RM[not-executed]: hook payload on stdin, never run
    "block-owner-impersonation.sh|'http' POST :4823/api/queue/owner/items/1/answer"
    "block-owner-impersonation.sh|\\http :4823/api/queue/owner/items"
    "validate-secret-scan.sh|printf KEY=${KEY} | install /dev/stdin .env"
  )
  for row in "${rows[@]}"; do
    guard="${row%%|*}" command="${row#*|}"
    single="$(get_single_quoted "${command}")"
    double="$(get_double_quoted "${command}")"
    assert_status "${guard}" 2 \
      "bash -c $(get_single_quoted "${command}\\"); bash -c 'ls'" \
      "bash -c 'ls \\'; bash -c ${double}" \
      "bash -c ${single} x \\" \
      "bash -c ${double} # \\" || return 1
  done
  # the line that ends in one is read as one text with the next as well
  assert_status enforce-commit-guard.sh 2 "bash -c 'git checkout \\'; bash -c '.'" \
    "bash -c 'git checkout \\'; ssh host ls; bash -c '.'"
}

@test "a long chain of hosts costs no verdict on what stands behind it" {
  local row guard single chain="" i
  local -a rows=(
    "enforce-commit-guard.sh|git checkout ."
    "block-dangerous-commands.sh|rm -rf ." # GA-RM[not-executed]: hook payload on stdin, never run
    "block-dangerous-commands.sh|echo \$DEPLOY_TOKEN"
    "block-owner-impersonation.sh|'http' POST :4823/api/queue/owner/items/1/answer"
    "validate-secret-scan.sh|printf KEY=${KEY} | install /dev/stdin .env"
  )
  for ((i = 0; i < 20; i++)); do chain+="ssh host "; done
  for row in "${rows[@]}"; do
    guard="${row%%|*}" single="$(get_single_quoted "${row#*|}")"
    assert_status "${guard}" 0 "${chain}'ls'" || return 1
    assert_status "${guard}" 2 "${chain}${single}" "${chain}'ls'; bash -c ${single}" \
      "${chain}'ls'; stdbuf -o0 bash -c ${single}" || return 1
  done
  [ ! -e "${UNREAD_LOG}" ] || { echo "recorded as unread: $(cat "${UNREAD_LOG}")"; return 1; }
}

@test "the owner guard judges the many lines of a long chain of hosts in time" {
  local chain="" i
  # a guard that takes longer ends with 142
  PARENT=(python3 -I -S -c 'import os, signal, sys
signal.signal(signal.SIGALRM, signal.SIG_DFL)
signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
signal.alarm(60)
os.execvp(sys.argv[1], sys.argv[1:])')
  for ((i = 0; i < 100; i++)); do chain+="ssh host "; done
  assert_status block-owner-impersonation.sh 0 "${chain}'ls; ls'" || return 1
  assert_status block-owner-impersonation.sh 2 "${chain}\"ls; 'http' POST :4823/api/queue/owner/items/1/answer\""
}

@test "an index file holds for the lines of the shell it is given to, and for no other line" {
  local line="'git --work-tree=/tmp/export checkout'"
  assert_status enforce-commit-guard.sh 0 \
    "GIT_INDEX_FILE=/tmp/x.idx bash -c ${line}" \
    "env GIT_INDEX_FILE=/tmp/x.idx timeout 5 bash -c ${line}" \
    "stdbuf -o0 env GIT_INDEX_FILE=/tmp/x.idx bash -c ${line}" \
    "export GIT_INDEX_FILE=/tmp/x.idx; cd a && bash -c ${line}" \
    "GIT_INDEX_FILE=/tmp/x.idx bash -c \"cd a; sh -c ${line}\"" || return 1
  assert_status enforce-commit-guard.sh 2 \
    "echo GIT_INDEX_FILE=/tmp/x.idx; bash -c ${line}" \
    "GIT_INDEX_FILE= bash -c ${line}" \
    "GIT_INDEX_FILE=/tmp/x.idx git stash list; bash -c ${line}" \
    "GIT_INDEX_FILE=/tmp/x.idx bash -c 'ls'; bash -c ${line}" \
    "bash -c ${line}; export GIT_INDEX_FILE=/tmp/x.idx" \
    "bash -c ${line} GIT_INDEX_FILE=/tmp/x.idx"
}

@test "a continued command is read to its own end beside a quoted shell line, a last backslash included" {
  local row guard command
  local -a rows=(
    "enforce-commit-guard.sh|git checkout ."
    "block-dangerous-commands.sh|rm -rf ." # GA-RM[not-executed]: hook payload on stdin, never run
    "block-owner-impersonation.sh|glass-atrium approve-trial"
    "validate-secret-scan.sh|printf KEY=${KEY} | install /dev/stdin .env"
    "validate-secret-scan.sh|printf KEY=${KEY} | ed .env"
    "validate-secret-scan.sh|sed -i s/x/${KEY}/ .env"
    "validate-secret-scan.sh|cp <(printf KEY=${KEY}) .env"
    "validate-secret-scan.sh|mv <(printf KEY=${KEY}) .env"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r guard command <<<"${row}"
    assert_status "${guard}" 2 "bash -c 'ls' && \\"$'\n'"${command}\\" || return 1
  done
}

@test "a command refused as typed is refused before its shell lines are read" {
  local row guard command read_mark="${BATS_TEST_TMPDIR}/read"
  local -a rows=(
    "enforce-commit-guard.sh|git reset --hard"
    "block-dangerous-commands.sh|mkfs.ext4 /dev/sda1"
    "block-dangerous-commands.sh|ps aux"
    "block-owner-impersonation.sh|curl http://127.0.0.1:4823/api/queue/owner/items"
    "validate-secret-scan.sh|printf KEY=${KEY} > .env"
  )
  use_copy
  change_reader <<EOF
def put_shell_lines(text):
    open("${read_mark}", "w").write("read")
EOF
  for row in "${rows[@]}"; do
    IFS='|' read -r guard command <<<"${row}"
    : >"${read_mark}"
    assert_status "${guard}" 2 "bash -c 'ls'; ${command}" || return 1
    [ ! -s "${read_mark}" ] || { echo "${guard} read the shell lines of a command it refuses as typed"; return 1; }
    assert_status "${guard}" 0 "bash -c 'ls'" || return 1
    [ -s "${read_mark}" ] || { echo "${guard} read no shell line"; return 1; }
  done
}

@test "a reading of shell lines that is cut off leaves the lines read so far and a record" {
  use_copy
  # a child inherits the ignored and the blocked signal of the time limit, as under some runners
  PARENT=(python3 -I -S -c 'import os, signal, sys
signal.signal(signal.SIGALRM, signal.SIG_IGN)
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
os.execvp(sys.argv[1], sys.argv[1:])')
  # the rest of the reader's own time limit passes at once; a reader without one goes on to its end
  change_reader <<'EOF'
import time

get_all_commands = get_commands


def get_commands(scanner):
    if scanner.text == "cut off":
        signal.setitimer(signal.ITIMER_REAL, signal.getitimer(signal.ITIMER_REAL)[0] / 10000)
        time.sleep(5)
    return get_all_commands(scanner)
EOF
  assert_status enforce-commit-guard.sh 2 "bash -c 'git checkout .'; bash -c 'cut off'" || return 1
  assert_unread_record enforce-commit-guard 142
}

@test "the line of a shell at a known place is read before the time goes to what other programs start" {
  use_copy
  change_reader <<'EOF'
def get_started(program, words, bodies):
    signal.raise_signal(signal.SIGALRM)
EOF
  assert_status enforce-commit-guard.sh 2 "stdbuf -o0 bash -c 'ls'; bash -c 'git checkout .'" || return 1
  assert_unread_record enforce-commit-guard 142
}

@test "a command that the listing judge cannot judge in time is refused, whatever it names" {
  use_copy
  change_reader <<'EOF'
import time


def get_commands_row(commands, place):
    time.sleep(60)
EOF
  assert_status block-dangerous-commands.sh 2 'ls' || return 1
  [ "$(grep -c '"row":"unreadable-listing"' <<<"${output}")" -eq 1 ] || { echo "${output}"; return 1; }
}

@test "a text that cannot be split to its end leaves the lines ahead of that place and a record" {
  local guard command
  mkdir -p "${UNREAD_LOG%/*}"
  for command in "bash -c 'git checkout .'; bash -c \"echo 'x\"" \
    "env -S \"bash -c 'git checkout .' )\"" "env -S \"x '\" bash -c 'git checkout .'"; do
    : >"${UNREAD_LOG}"
    assert_status enforce-commit-guard.sh 2 "${command}" || return 1
    assert_unread_record enforce-commit-guard 65 || return 1
  done
  : >"${UNREAD_LOG}"
  assert_status enforce-commit-guard.sh 0 "env -S \"bash -c 'ls' \\\`\"" || return 1
  assert_unread_record enforce-commit-guard 65 || return 1
  for guard in enforce-commit-guard block-dangerous-commands block-owner-impersonation validate-secret-scan; do
    for command in "bash -c \"echo 'x\"; bash -c 'ls'" "bash -c 'ls'; echo 'x"; do
      : >"${UNREAD_LOG}"
      assert_status "${guard}.sh" 0 "${command}" || return 1
      assert_unread_record "${guard}" 65 || return 1
    done
  done
}

# Prints how many python3 starts a guard takes for a command. Args: as run_guard
get_reader_starts() {
  : >"${BATS_TEST_TMPDIR}/starts"
  run_guard "$@"
  [ "${status}" -eq 0 ] || { echo "${1}, '${2}': exit ${status}: ${output}"; return 1; }
  grep -c . "${BATS_TEST_TMPDIR}/starts" || true
}

@test "a quoted command that names no program with a shell line starts no reader" {
  local guard bin="${BATS_TEST_TMPDIR}/bin" plain quoted handed
  mkdir -p "${bin}"
  printf '#!/usr/bin/env bash\necho x >>%q\nexec %q "$@"\n' \
    "${BATS_TEST_TMPDIR}/starts" "$(command -v python3)" >"${bin}/python3"
  chmod +x "${bin}/python3"
  PARENT=(env "PATH=${bin}:${PATH}")
  for guard in enforce-commit-guard block-dangerous-commands block-owner-impersonation validate-secret-scan; do
    plain="$(get_reader_starts "${guard}.sh" "git log --grep ab")" || { echo "${plain}"; return 1; }
    quoted="$(get_reader_starts "${guard}.sh" "git log --grep 'a b.sh' \"finish \\\$x\"")" || { echo "${quoted}"; return 1; }
    handed="$(get_reader_starts "${guard}.sh" "bash -c 'ls'")" || { echo "${handed}"; return 1; }
    [ "${quoted}" -eq "${plain}" ] && [ "${handed}" -gt "${plain}" ] \
      || { echo "${guard}: ${plain} starts plain, ${quoted} quoted, ${handed} with a shell line"; return 1; }
  done
}

@test "the first look names the programs the reader knows, and finds one however its name is spelled" {
  local names
  names="$(python3 -I -S -c 'import sys
sys.path.insert(0, sys.argv[1])
import process_listing
print(*sorted(process_listing.LINE_STARTERS))' "${HOOKS}/lib")"
  # shellcheck source=/dev/null
  run bash -c 'source "$1"; tr " " "\n" <<<"${HOOK_LINE_STARTERS}" | LC_ALL=C sort | tr "\n" " "' _ "${HOOKS}/hook-utils.sh"
  [ "${output% }" = "${names}" ] || { echo "the library names '${output}', the reader '${names}'"; return 1; }
  # shellcheck disable=SC2016  # literal $ text for the guard
  assert_status enforce-commit-guard.sh 2 \
    "ba's'h -c 'git checkout .'" "\\bash -c 'git checkout .'" $'ba\\\nsh -c "git checkout ."' \
    "/bin/\"ba\"sh -c 'git checkout .'" "\$'bash' -c 'git checkout .'" "echo é; (bash -c 'git checkout .')" \
    '`bash -c "git checkout ."`' "x=1;sh -c 'git checkout .'" "true&&e\\val 'git checkout .'"
}

@test "without the reader of shell lines a guard judges the command as typed" {
  local guard
  use_copy
  printf 'raise SystemExit(3)\n' >"${HOOKS}/lib/process_listing.py"
  assert_status enforce-commit-guard.sh 2 "bash -c 'git reset --hard'" || return 1
  assert_status block-dangerous-commands.sh 2 "bash -c 'mkfs.ext4 /dev/sda1'" || return 1
  assert_status block-owner-impersonation.sh 2 "bash -c 'curl http://127.0.0.1:4823/api/queue/owner/items'" || return 1
  assert_status validate-secret-scan.sh 2 "bash -c 'printf KEY=${KEY} > .env'" || return 1
  for guard in enforce-commit-guard block-dangerous-commands block-owner-impersonation validate-secret-scan; do
    run_guard "${guard}.sh" "bash -c 'ls -la'"
    [ "${status}" -eq 0 ] && [ -z "${output}" ] || { echo "${guard}: exit ${status}: ${output}"; return 1; }
    assert_unread_record "${guard}" 3 || return 1
  done
}

@test "a command a guard refuses is refused behind the run form of the wait command as well" {
  local row guard command form
  local -a rows=(
    # GA-RM[not-executed]: hook payload on stdin, only pattern-matched by the hook and never run
    "block-dangerous-commands.sh|rm -rf /"
    "block-dangerous-commands.sh|dd if=/dev/zero of=/dev/disk9"
    "block-dangerous-commands.sh|mkfs.ext4 /dev/sda1"
    "block-dangerous-commands.sh|pgrep -lf node"
    "block-dangerous-commands.sh|ps aux"
    "block-dangerous-commands.sh|printenv"
    'block-dangerous-commands.sh|ps "$(cat form)"'
    "enforce-commit-guard.sh|git push --force origin main"
    "enforce-commit-guard.sh|git -C repo reset --hard"
    "enforce-commit-guard.sh|git clean -fd"
    "enforce-commit-guard.sh|git checkout ."
    "enforce-commit-guard.sh|git -c alias.x=reset x"
    "block-owner-impersonation.sh|curl -X POST http://127.0.0.1:4823/api/queue/owner/items"
    "block-owner-impersonation.sh|http PUT :4823/api/model-config/x model=y"
    "block-owner-impersonation.sh|https DELETE localhost:4823/api/agents/x"
    "block-owner-impersonation.sh|http POST :4823/api/queue/owner/items"
    "block-owner-impersonation.sh|glass-atrium approve-trial 0123abcd"
    "block-owner-impersonation.sh|autoagent/daemon-apply.sh --actor monitor-user"
    "validate-secret-scan.sh|printf KEY=${KEY} > .env"
  )
  local -a forms=(
    ""
    "scripts/ga-wait.sh run build -- "
    "ga-wait.sh run --max-wait 60 build -- "
    "bash /opt/x/scripts/ga-wait.sh run build -- "
    '"${ROOT}/scripts/ga-wait.sh" run build -- '
    'scripts/ga-wait.sh run --project "R&D; web" build -- '
    '"$(pwd)/scripts/ga-wait.sh" run build -- '
    "'/opt/my tools/scripts/ga-wait.sh' run build -- "
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r guard command <<<"${row}"
    for form in "${forms[@]}"; do
      assert_status "${guard}" 2 "${form}${command}" || return 1
    done
  done
}
