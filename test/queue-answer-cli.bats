#!/usr/bin/env bats
# shellcheck disable=SC2154,SC2329,SC2317,SC2030,SC2031,SC2310,SC2312  # bats injects BATS_*/status/output; the stand-ins are called by the sourced lib; each @test's subshell owns the values its helpers read
# lib/ga-queue-answer.sh — `glass-atrium queue-answer`: switch on, follow the monitor's port, plain off, final off.
# Hermetic: a scratch folder stands in for the system folder, the test account for the system account, and a function
# defined after sourcing for sudo. No row runs sudo, writes under /etc, asks the monitor or reads the real halves.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
LIB="${GA}/lib/ga-queue-answer.sh"
EXAMPLES="${GA}/monitor/test/fixtures/answer-settings"

readonly OFF="off - 0 off"

setup() {
  unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
  # shellcheck source=lib/ga-queue-answer.sh
  source "${LIB}"
  ACCOUNT="$(/usr/bin/id -u)"
  TOP="${BATS_TEST_TMPDIR}/system"
  FOLDER="${TOP}/glass-atrium"
  SETTINGS="${FOLDER}/answer-settings"
  HALVES="${BATS_TEST_TMPDIR}/data/queue-answer"
  STEPS="${BATS_TEST_TMPDIR}/steps"
  PORT=16145 DRIFT=0 IS_TERMINAL=true IS_PASSWORDLESS=false STEP_PRELUDE=""
  mkdir -m 755 "${TOP}"
  : >"${STEPS}"
}

# The administrator step without an administrator: the program sudo would start, run as the test account.
_ga_queue_answer_sudo_stand_in() {
  if [[ "$1" == -n ]]; then "${IS_PASSWORDLESS}" && return 0 || return 1; fi
  printf 'step\n' >>"${STEPS}"
  before_step
  [[ "$1 $2 $3" == "-- /bin/sh -c" ]] || return 99
  # shift, no slice: bash 3.2 makes one word of a slice under the entry point's IFS
  shift 3
  if [[ -z "${STEP_PRELUDE}" ]]; then
    /bin/sh -c "$@"
    return
  fi
  local script="${STEP_PRELUDE}"$'\n'"$1"
  shift
  /bin/bash -c "${script}" "$@"
}

before_step() { :; }

# <typed word> <act> [level] → the act on the scratch folder
act() {
  _ga_queue_answer_sudo() { _ga_queue_answer_sudo_stand_in "$@"; }
  _ga_queue_answer_is_terminal() { "${IS_TERMINAL}"; }
  _ga_queue_answer_get_port() { [[ -n "${PORT}" ]] && printf '%s\n' "${PORT}"; }
  get_integrity_drift() { printf '%s\n' "${DRIFT}"; }
  _ga_queue_answer_run "$2" "${3:-}" "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}" <<<"$1"
}

# act, failing the test with its output unless it ends in status 0
act_ok() {
  run act "$@"
  [[ "${status}" -eq 0 ]] || {
    echo "$2: exit ${status}: ${output}"
    return 1
  }
}

# The shell reader's answer as one line: level, port, number of keys, day of the host check
read_answer() {
  local keys
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  keys="$(printf '%s' "${ANSWER_SETTINGS_KEYS}" | wc -l)"
  printf '%s %s %s %s\n' "${ANSWER_SETTINGS_LEVEL}" "${ANSWER_SETTINGS_PORT:--}" "${keys//[[:space:]]/}" "${ANSWER_SETTINGS_CHECK_DATE:-off}"
}

# <row name> <expected> → fails naming the row when the shell reader answers anything else
assert_answer() {
  local answer
  answer="$(read_answer)"
  [[ "${answer}" == "$2" ]] || {
    echo "$1: expected '$2', answered '${answer}'"
    return 1
  }
}

# <example> <half> → that shared example as the state before the act, with the modes the command gives
set_state() {
  mkdir -p "${FOLDER}" "${HALVES}"
  chmod 755 "${FOLDER}"
  cp "${EXAMPLES}/$1.txt" "${SETTINGS}"
  cp "${EXAMPLES}/halves/$2/"* "${HALVES}/"
  chmod 644 "${SETTINGS}"
  chmod 600 "${HALVES}/"*
}

# Everything an act could change, as text
get_state() { (
  cd -- "${BATS_TEST_TMPDIR}" && ls -lnR system data 2>/dev/null
  cat "${SETTINGS}" "${HALVES}/"* 2>/dev/null
) || true; }

get_mode() { perl -e 'printf "%o\n", (stat $ARGV[0])[2] & 07777' -- "$1"; }

@test "switching on writes the form and both halves of the switch, at either level" {
  local level value
  for level in deny deny-and-allow; do
    act_ok on on "${level}" || return 1
    value="$(cat "${HALVES}/switch")"
    [[ "$(cat "${SETTINGS}")" == "version=1
port=16145
level=${level}
switch=$(printf '%s' "${value}" | get_answer_settings_digest)
end" ]] || {
      cat "${SETTINGS}"
      return 1
    }
    assert_answer "${level}" "${level} 16145 0 off" || return 1
    [[ "$(get_mode "${SETTINGS}") $(get_mode "${FOLDER}") $(get_mode "${HALVES}/switch")" == "644 755 600" ]] || return 1
    [[ "${output}" == *"The readers now answer: ${level}, port 16145"* ]] || return 1
  done
}

@test "the monitor's reader answers what the shell reader answers after each act" {
  local tsx="${GA}/monitor/node_modules/.bin/tsx" typed act level rows=0 shell monitor want
  [[ -x "${tsx}" ]] || skip "not run: the monitor's packages are not installed"
  cat >"${BATS_TEST_TMPDIR}/read.mts" <<'TS'
const [reader, account, halves, file, ...folders] = process.argv.slice(2);
const { getAnswerSettingsFrom } = await import(reader!);
const uid = { system: Number(account), account: Number(account) };
const answer = await getAnswerSettingsFrom({ uid, folders, file, halves });
console.log(answer.level === "off" ? "off - 0 off" : `${answer.level} ${answer.port} ${answer.keys.length} ${answer.hostCheck?.date ?? "off"}`);
TS
  set_state host-check own
  while read -r typed act level; do
    PORT=$((16145 + rows))
    act_ok "${typed}" "${act}" "${level}" || return 1
    shell="$(read_answer)"
    monitor="$("${tsx}" "${BATS_TEST_TMPDIR}/read.mts" "${GA}/monitor/src/server/queue/answer-settings.ts" \
      "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}")"
    want="${level:-deny-and-allow}"
    [[ "${act}" != *off ]] || want=off
    [[ "${monitor}" == "${shell}" && "${shell%% *}" == "${want}" ]] || {
      echo "after ${act} ${level}: the monitor answers '${monitor}', the shell '${shell}'"
      return 1
    }
    rows=$((rows + 1))
  done <<'ROWS'
port port
on on deny-and-allow
on on deny
no off
on on deny
no final-off
ROWS
  [[ "${rows}" -eq 6 ]]
}

@test "the command says what it changes before the administrator step, and shows the exact bytes" {
  local before shown
  before_step() { cp "${BATS_TEST_TMPDIR}/out" "${BATS_TEST_TMPDIR}/out-before-step"; }
  act on on deny >"${BATS_TEST_TMPDIR}/out" 2>&1 || {
    cat "${BATS_TEST_TMPDIR}/out"
    return 1
  }
  before="$(cat "${BATS_TEST_TMPDIR}/out-before-step")"
  shown="$(sed -n 's/^  | //p' "${BATS_TEST_TMPDIR}/out-before-step")"
  [[ "${shown}" == "$(cat "${SETTINGS}")" && "${before}" == *"${SETTINGS}"* && "${before}" == *"refuse a waiting permission prompt"* ]] || {
    echo "${before}"
    return 1
  }
}

@test "script and scratch files swapped after the display change nothing in the written bytes" {
  local copy="${BATS_TEST_TMPDIR}/copy" file
  mkdir -p "${copy}/lib" "${copy}/hooks/lib" "${copy}/scratch"
  cp "${LIB}" "${copy}/lib/"
  cp "${GA}/hooks/lib/permission-answer.sh" "${copy}/hooks/lib/"
  # every file the account can write, the running command's own included, is another one when the step starts
  # mktemp by function too: macOS's own puts a nameless file in the account's folder whatever TMPDIR says
  # shellcheck disable=SC2016  # expanded by the child shell
  TMPDIR="${copy}/scratch" run bash -c 'source "$1/lib/ga-queue-answer.sh"; shift
    /usr/bin/mktemp() { command /usr/bin/mktemp "$@" "${TMPDIR}/tmp.XXXXXX"; }; mktemp() { /usr/bin/mktemp "$@"; }
    _ga_queue_answer_is_terminal() { :; }; _ga_queue_answer_get_port() { echo 16145; }; get_integrity_drift() { echo 0; }
    _ga_queue_answer_sudo() {
      [[ "$1" != -n ]] || return 1
      while IFS= read -r file; do printf "swapped\n" >"${file}"; done < <(find "${SWAP[@]}" -type f)
      "${@:2}"
    }
    SWAP=("$1" "$2"); shift 2
    _ga_queue_answer_run on deny "$@"' _ "${copy}" "${copy}" "${HALVES}" \
    "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}" <<<on
  [[ "$(cat "${copy}/lib/ga-queue-answer.sh")" == swapped ]] || return 1
  [[ "$(sed -n 's/^  | //p' <<<"${output}")" == "$(cat "${SETTINGS}")" ]] || {
    echo "${output}"
    return 1
  }
  # the swapped half no longer matches the digest, so the run ends as the failure it is
  [[ "${status}" -ne 0 ]] || return 1
  assert_answer "a swapped half" "${OFF}"
}

@test "the administrator step names system programs by absolute path and no place the account can write" {
  local word script="${GA_QUEUE_ANSWER_ADMINISTRATOR_STEP}"
  _ga_queue_answer_sudo() {
    [[ "$1" != -n ]] || return 1
    printf '%s\0' "$@" >"${BATS_TEST_TMPDIR}/step-arguments"
    return 1
  }
  _ga_queue_answer_is_terminal() { :; }
  _ga_queue_answer_get_port() { echo 16145; }
  get_integrity_drift() { echo 0; }
  run _ga_queue_answer_run on deny "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}" <<<on
  # a file of no keys holds no slash, so whatever does is a place
  while IFS= read -r -d '' word; do
    case "${word}" in
      /bin/sh | "${script}" | "${TOP}" | "${FOLDER}") ;;
      */*)
        echo "the step is handed ${word}"
        return 1
        ;;
      *) ;;
    esac
  done <"${BATS_TEST_TMPDIR}/step-arguments"
  if grep -oE '(^|[^[:alnum:]_])/[[:alnum:]_./-]+' <<<"${script}" | grep -vE '/(usr/)?bin/[a-z]+$'; then return 1; fi
  for word in id mkdir mktemp chmod cat mv rm; do
    # every mention of the program carries its folder
    [[ "$(grep -oE "[^[:space:]\$(]*\\b${word} " <<<"${script}" | grep -cv '^/\(usr/\)\{0,1\}bin/')" -eq 0 ]] || {
      echo "${word} runs by its bare name"
      return 1
    }
  done
}

# Stands in for the one program every tool runs under: records each argument list, then answers for sudo alone.
use_recording_env() {
  ARGUMENTS="${BATS_TEST_TMPDIR}/arguments"
  : >"${ARGUMENTS}"
  # shellcheck disable=SC2317
  /usr/bin/env() {
    printf '%s\n' "$*" >>"${ARGUMENTS}"
    [[ "$*" == *"/usr/bin/sudo"* ]] || {
      command /usr/bin/env "$@"
      return
    }
    # what sudo would be started with: the same cleared environment, a stand-in at its place
    local words=("$@") index
    for index in "${!words[@]}"; do [[ "${words[index]}" != /usr/bin/sudo ]] || words[index]="${BATS_TEST_TMPDIR}/sudo-stand-in"; done
    command /usr/bin/env "${words[@]}"
  }
}

# A stand-in for sudo with its documented rules: a right is cached after a password unless -k comes with a command,
# and -k also ignores a cached one. Each password asked is one line in `asked`. A rule without a password is named in
# `passwordless`: `all` programs, `other` for another program than the shell, which the list form is granted for too, or
# `unlisted` for all programs on a system whose list form always asks.
write_sudo_stand_in() {
  cat >"$1" <<SUDO
#!/bin/bash
top='${BATS_TEST_TMPDIR}'
SUDO
  cat >>"$1" <<'SUDO'
/usr/bin/env >"${top}/sudo-environment"
is_fresh=false is_silent=false is_list=false
while [[ "${1:-}" == -* ]]; do
  case "$1" in
    -k) is_fresh=true ;;
    -n) is_silent=true ;;
    -l) is_list=true ;;
    --) shift; break ;;
    *) exit 98 ;;
  esac
  shift
done
rule=""
[[ ! -e "${top}/passwordless" ]] || rule="$(cat "${top}/passwordless")"
case "${rule}:${is_list}" in
  all:* | other:true | unlisted:false) is_granted=true ;;
  *) is_granted=false ;;
esac
if ! "${is_granted}" && { "${is_fresh}" || [[ ! -e "${top}/cached" ]]; }; then
  ! "${is_silent}" || exit 1
  echo asked >>"${top}/asked"
  "${is_fresh}" || : >"${top}/cached"
fi
"${is_list}" || exec "$@"
SUDO
  chmod +x "$1"
}

# The command with its own sudo function, over the stand-in
act_with_sudo() {
  _ga_queue_answer_is_terminal() { :; }
  _ga_queue_answer_get_port() { echo 16145; }
  get_integrity_drift() { echo 0; }
  _ga_queue_answer_run "$1" "${2:-}" "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}" <<<"$1"
}

@test "sudo runs by its absolute path in a cleared environment, past a planted one and a password helper" {
  local bin="${BATS_TEST_TMPDIR}/bin"
  mkdir "${bin}"
  printf '#!/bin/sh\n: >"%s/planted-ran"\nexit 0\n' "${BATS_TEST_TMPDIR}" | tee "${bin}/sudo" >"${bin}/askpass"
  chmod +x "${bin}/"*
  use_recording_env
  write_sudo_stand_in "${BATS_TEST_TMPDIR}/sudo-stand-in"
  export SUDO_ASKPASS="${bin}/askpass"
  PATH="${bin}:${PATH}" run act_with_sudo on deny
  [[ "${status}" -eq 0 && ! -e "${BATS_TEST_TMPDIR}/planted-ran" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  if grep -E '^(PATH|HOME|SUDO_ASKPASS)=.*('"${bin}"'|'"${HOME}"')' "${BATS_TEST_TMPDIR}/sudo-environment"; then return 1; fi
  grep -q -- '-i /usr/bin/sudo -k -- /bin/sh -c' "${ARGUMENTS}" || return 1
  # neither the form that reads a password from standard input nor the one that asks a helper
  if grep -E 'sudo .*(-S|-A|--stdin|--askpass)( |$)' "${ARGUMENTS}"; then return 1; fi
}

@test "each run asks for the password, also right after another one, and leaves no right behind" {
  use_recording_env
  write_sudo_stand_in "${BATS_TEST_TMPDIR}/sudo-stand-in"
  : >"${BATS_TEST_TMPDIR}/cached"
  run act_with_sudo on deny
  [[ "${status}" -eq 0 && "$(wc -l <"${BATS_TEST_TMPDIR}/asked")" -eq 1 ]] || {
    echo "first run: ${output}"
    return 1
  }
  mv "${BATS_TEST_TMPDIR}/cached" "${BATS_TEST_TMPDIR}/cached-by-another-program"
  run act_with_sudo on deny
  [[ "${status}" -eq 0 && "$(wc -l <"${BATS_TEST_TMPDIR}/asked")" -eq 2 && ! -e "${BATS_TEST_TMPDIR}/cached" ]]
}

@test "switching on is refused where sudo asks this account for no password, for any program and in any form" {
  local rule
  use_recording_env
  write_sudo_stand_in "${BATS_TEST_TMPDIR}/sudo-stand-in"
  for rule in all other unlisted; do
    printf '%s\n' "${rule}" >"${BATS_TEST_TMPDIR}/passwordless"
    run act_with_sudo on deny
    [[ "${status}" -eq 4 && "${output}" == *"without a password"* && ! -e "${SETTINGS}" && ! -e "${HALVES}/switch" ]] || {
      echo "rule ${rule}: exit ${status}: ${output}"
      return 1
    }
  done
}

@test "the random value is new each time, 256 bits from the system source, and stays out of arguments, output and traces" {
  local first value
  use_recording_env
  write_sudo_stand_in "${BATS_TEST_TMPDIR}/sudo-stand-in"
  run act_with_sudo on deny
  first="$(cat "${HALVES}/switch")"
  # shellcheck disable=SC2317
  traced() {
    set -x
    act_with_sudo "$@"
  }
  run traced on deny
  value="$(cat "${HALVES}/switch")"
  [[ "${status}" -eq 0 && "${value}" =~ ^[0-9a-f]{64}$ && "${value}" != "${first}" ]] || {
    echo "exit ${status}: ${value} after ${first}"
    return 1
  }
  grep -q -- '^-i /usr/bin/od -An -v -N32 -tx1 /dev/urandom$' "${ARGUMENTS}" || return 1
  [[ "$(cat "${ARGUMENTS}")${output}" != *"${value}"* ]]
}

@test "every refusal changes nothing and never reaches the administrator step" {
  local row act level typed before
  set_state deny own
  chmod 755 "${TOP}"
  for row in terminal agent entrypoint drift drift-unread port passwordless word linked-folder linked-file folder-at-file open-folder; do
    for act in on port; do
      level="" typed="${act}"
      [[ "${act}" != on ]] || level=deny-and-allow
      PORT=16200 DRIFT=0 IS_TERMINAL=true IS_PASSWORDLESS=false
      unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
      case "${row}" in
        terminal) IS_TERMINAL=false ;;
        agent) export CLAUDECODE=1 ;;
        entrypoint) export CLAUDE_CODE_ENTRYPOINT=cli ;;
        drift) DRIFT=2 ;;
        drift-unread) DRIFT="" ;;
        port) PORT="" ;;
        passwordless) IS_PASSWORDLESS=true ;;
        word) typed="y" ;;
        linked-folder) mv "${FOLDER}" "${FOLDER}.real" && ln -s glass-atrium.real "${FOLDER}" ;;
        linked-file) mv "${SETTINGS}" "${SETTINGS}.real" && ln -s answer-settings.real "${SETTINGS}" ;;
        folder-at-file) mv "${SETTINGS}" "${SETTINGS}.real" && mkdir "${SETTINGS}" ;;
        open-folder) chmod g+w "${FOLDER}" ;;
        *) return 1 ;;
      esac
      before="$(get_state)"
      run act "${typed}" "${act}" "${level}"
      [[ "${status}" -eq 4 && "$(get_state)" == "${before}" && ! -s "${STEPS}" && "${output}" == *"queue-answer: "* ]] || {
        echo "${row}, ${act}: exit ${status}: ${output}"
        return 1
      }
      case "${row}" in
        linked-folder) rm -- "${FOLDER}" && mv "${FOLDER}.real" "${FOLDER}" ;;
        linked-file) rm -- "${SETTINGS}" && mv "${SETTINGS}.real" "${SETTINGS}" ;;
        folder-at-file) rmdir "${SETTINGS}" && mv "${SETTINGS}.real" "${SETTINGS}" ;;
        open-folder) chmod g-w "${FOLDER}" ;;
        *) ;;
      esac
    done
  done
}

@test "the administrator step itself refuses a link, another kind of file and another account, whatever was checked before it" {
  local row uid before
  for row in none linked-folder linked-file folder-at-file account; do
    uid="${ACCOUNT}"
    set_state deny own
    case "${row}" in
      linked-folder) mv "${FOLDER}" "${FOLDER}.real" && ln -s glass-atrium.real "${FOLDER}" ;;
      linked-file) mv "${SETTINGS}" "${SETTINGS}.real" && ln -s answer-settings.real "${SETTINGS}" ;;
      folder-at-file) mv "${SETTINGS}" "${SETTINGS}.real" && mkdir "${SETTINGS}" ;;
      account) uid=$((ACCOUNT + 1)) ;;
      *) ;;
    esac
    before="$(get_state)"
    run /bin/sh -c "${GA_QUEUE_ANSWER_ADMINISTRATOR_STEP}" queue-answer "${uid}" "${SETTINGS##*/}" "the ${row} text" "${TOP}" "${FOLDER}"
    if [[ "${row}" == none ]]; then
      [[ "${status}" -eq 0 && "$(cat "${SETTINGS}")" == "the none text" ]] || return 1
      continue
    fi
    [[ "${status}" -ne 0 && "$(get_state)" == "${before}" ]] || {
      echo "${row}: exit ${status}: ${output}"
      return 1
    }
    case "${row}" in
      linked-folder) rm -- "${FOLDER}" && mv "${FOLDER}.real" "${FOLDER}" ;;
      linked-file) rm -- "${SETTINGS}" && mv "${SETTINGS}.real" "${SETTINGS}" ;;
      folder-at-file) rmdir "${SETTINGS}" && mv "${SETTINGS}.real" "${SETTINGS}" ;;
      *) ;;
    esac
  done
}

@test "an administrator step cut off at any program leaves the old file whole, and the switch off" {
  local program before
  for program in /usr/bin/id /usr/bin/mktemp /bin/chmod /bin/cat /bin/mv; do
    set_state deny own
    before="$(cat "${SETTINGS}")"
    # shellcheck disable=SC2016  # expanded by the step's own shell
    STEP_PRELUDE="${program}"'() { kill -KILL $$; }'
    run act on on deny-and-allow
    [[ "${status}" -eq 5 && "$(cat "${SETTINGS}")" == "${before}" && "${output}" == *"The readers now answer: off."* ]] || {
      echo "cut off at ${program}: exit ${status}: ${output}"
      return 1
    }
    assert_answer "cut off at ${program}" "${OFF}" || return 1
  done
}

@test "a first switch-on cut off while the folder is made reads as off" {
  # shellcheck disable=SC2016  # expanded by the step's own shell
  STEP_PRELUDE='/bin/mkdir() { command /bin/mkdir "$@"; kill -KILL $$; }'
  run act on on deny
  [[ "${status}" -eq 5 && -d "${FOLDER}" && ! -e "${SETTINGS}" ]] || return 1
  assert_answer "an empty folder" "${OFF}"
}

@test "a write that comes out short is not put in place" {
  local before
  set_state deny own
  before="$(cat "${SETTINGS}")"
  STEP_PRELUDE='printf() { builtin printf "version=1\n"; }'
  run act on on deny-and-allow
  [[ "${status}" -eq 5 && "$(cat "${SETTINGS}")" == "${before}" && "$(ls -A "${FOLDER}")" == answer-settings ]] || {
    echo "exit ${status}: ${output}"
    ls -lA "${FOLDER}"
    return 1
  }
  assert_answer "a short write" "${OFF}"
}

@test "the whole command killed before the file is written reads as off, and after it as what was asked" {
  local place expected
  for place in before after; do
    set_state deny own
    # shellcheck disable=SC2016  # expanded by the step's own shell
    case "${place}" in
      before) STEP_PRELUDE='kill -KILL $PPID; exit 1' expected="${OFF}" ;;
      *) STEP_PRELUDE='/bin/mv() { command /bin/mv "$@"; kill -KILL $PPID; }' expected="deny-and-allow 16145 0 off" ;;
    esac
    run act on on deny-and-allow
    [[ "${status}" -ne 0 ]] || return 1
    assert_answer "killed ${place} the step" "${expected}" || return 1
  done
}

@test "a half that cannot be made stops before the administrator step" {
  [[ "${ACCOUNT}" -ne 0 ]] || skip "root writes into any folder"
  mkdir -p "${HALVES}"
  chmod 500 "${HALVES}"
  run act on on deny
  chmod 700 "${HALVES}"
  [[ "${status}" -eq 5 && ! -s "${STEPS}" && ! -e "${SETTINGS}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "switching on keeps the keys the file holds and lists every one of them" {
  local keys id
  set_state keys-active-and-pending own
  keys="$(sed -n 's/^key=//p' "${SETTINGS}")"
  act_ok on on deny || return 1
  [[ "$(sed -n 's/^key=//p' "${SETTINGS}")" == "${keys}" ]] || return 1
  while IFS=' ' read -r _ id _; do
    grep -v '^  | ' <<<"${output}" | grep -qF -- "${id}" || {
      echo "not listed: ${id}"
      return 1
    }
  done <<<"${keys}"
}

@test "a file the readers cannot vouch for hands nothing on, and the command says so" {
  set_state keys-active-and-pending own
  chmod g+w "${SETTINGS}"
  act_ok on on deny || return 1
  [[ "${output}" == *"nothing is taken over from it"* ]] || return 1
  assert_answer "no key taken over" "deny 16145 0 off"
}

# <length of the first id> <length of the last> → a switched-off file of six keys
set_long_file() {
  local public index length filler
  public="$(sed -n 's/^key=active [^ ]* //p' "${EXAMPLES}/keys-active-and-pending.txt")"
  mkdir -p "${FOLDER}"
  {
    printf 'version=1\nport=16145\nlevel=off\n'
    for index in 1 2 3 4 5 6; do
      length=1364
      [[ "${index}" -ne 1 ]] || length="$1"
      [[ "${index}" -ne 6 ]] || length="$2"
      printf -v filler '%*s' "$((length - 1))" ''
      printf 'key=pending %s%s %s\n' "${index}" "${filler// /A}" "${public}"
    done
    printf 'end\n'
  } >"${SETTINGS}"
}

@test "switching on fills the file up to the size the readers accept, and names that size when it would be larger" {
  local before
  set_long_file 1364 436
  act_ok on on deny || return 1
  [[ "$(wc -c <"${SETTINGS}")" -eq "${ANSWER_SETTINGS_MAX_BYTES}" ]] || return 1
  assert_answer "the largest file" "deny 16145 6 off" || return 1
  : >"${STEPS}"
  set_long_file 1363 438
  before="$(cat "${SETTINGS}")"
  run act on on deny
  [[ "${status}" -eq 5 && "${output}" == *"${ANSWER_SETTINGS_MAX_BYTES} bytes"* && ! -s "${STEPS}" && "$(cat "${SETTINGS}")" == "${before}" ]] || {
    echo "one byte more: exit ${status}: ${output}"
    return 1
  }
}

@test "a changed port while on keeps level, keys and host check, under a new value" {
  local old
  set_state host-check own
  old="$(cat "${HALVES}/switch")"
  PORT=16200
  act_ok port port || return 1
  assert_answer "the new port" "deny-and-allow 16200 1 2026-03-14" || return 1
  [[ "$(cat "${HALVES}/switch")" != "${old}" ]]
}

@test "a port that is already in the file asks for no password" {
  local before
  set_state deny own
  before="$(get_state)"
  act_ok port port || return 1
  [[ ! -s "${STEPS}" && "$(get_state)" == "${before}" ]]
}

@test "a changed port while off lowers the file, so the old half brings nothing back" {
  local copy="${BATS_TEST_TMPDIR}/copy"
  set_state host-check own
  cp -Rp "${HALVES}" "${copy}"
  act_ok no off || return 1
  PORT=16200
  act_ok port port || return 1
  [[ "$(cat "${SETTINGS}")" == "version=1
port=16200
level=off
$(grep '^key=' "${EXAMPLES}/host-check.txt")
end" ]] || {
    cat "${SETTINGS}"
    return 1
  }
  cp -p "${copy}/"* "${HALVES}/"
  assert_answer "the old halves put back" "${OFF}"
}

@test "plain off needs no terminal, no password and no whole install, and switches the host check off too" {
  set_state host-check own
  IS_TERMINAL=false DRIFT=3 PORT="" IS_PASSWORDLESS=true
  CLAUDECODE=1 act_ok "" off || return 1
  [[ ! -s "${STEPS}" && ! -e "${HALVES}/switch" && ! -e "${HALVES}/host-check-switch" ]] || return 1
  [[ "${output}" == *"copy"*"queue-answer final-off"* ]] || {
    echo "${output}"
    return 1
  }
  assert_answer "plain off" "${OFF}"
}

@test "off empties a half before removing it, so a second name made earlier holds nothing" {
  local name
  set_state host-check own
  for name in switch host-check-switch; do ln "${HALVES}/${name}" "${BATS_TEST_TMPDIR}/earlier-${name}"; done
  # a half its owner may only read is emptied all the same
  chmod 400 "${HALVES}/switch"
  act_ok no off || return 1
  for name in switch host-check-switch; do
    [[ -f "${BATS_TEST_TMPDIR}/earlier-${name}" && ! -s "${BATS_TEST_TMPDIR}/earlier-${name}" ]] || {
      echo "the second name of ${name} still holds the value"
      return 1
    }
  done
}

@test "a link in place of a half is removed and never followed, by off and by on" {
  local other="${BATS_TEST_TMPDIR}/other" act
  printf 'untouched\n' >"${other}"
  for act in off on; do
    set_state deny own
    rm -- "${HALVES}/switch"
    ln -s "${other}" "${HALVES}/switch"
    act_ok "${act}" "${act}" "$([[ "${act}" == off ]] || echo deny)" || return 1
    [[ "$(cat "${other}")" == untouched && ! -L "${HALVES}/switch" ]] || return 1
  done
}

@test "an off that cannot be done says that the old value remains, and fails" {
  [[ "$(/usr/bin/uname -s)" == Darwin ]] || skip "the flag that blocks the file's own account is macOS's own"
  set_state deny own
  /usr/bin/chflags uchg "${HALVES}/switch"
  run act no off
  /usr/bin/chflags nouchg "${HALVES}/switch"
  [[ "${status}" -eq 5 && "${output}" == *"still holds the old value"* && "${output}" == *"deny, port 16145"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
}

@test "a half that is emptied but cannot be removed reads as off, and the command says what is left" {
  [[ "${ACCOUNT}" -ne 0 ]] || skip "root removes from any folder"
  set_state deny own
  chmod 500 "${HALVES}"
  run act no off
  chmod 700 "${HALVES}"
  [[ "${status}" -eq 5 && ! -s "${HALVES}/switch" && "${output}" == *"could not be removed"* ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  assert_answer "an empty half" "${OFF}"
}

@test "a copy put back undoes a plain off and nothing undoes the final one, whichever way it is reached" {
  local copy="${BATS_TEST_TMPDIR}/copy" typed act
  while read -r typed act; do
    set_state host-check own
    cp -Rp "${HALVES}/." "${copy}"
    act_ok no off || return 1
    cp -p "${copy}/"* "${HALVES}/"
    assert_answer "a copy after a plain off" "deny-and-allow 16145 1 2026-03-14" || return 1
    act_ok "${typed}" "${act}" || return 1
    cp -p "${copy}/"* "${HALVES}/"
    assert_answer "a copy after ${act} with '${typed}'" "${OFF}" || return 1
    [[ "$(sed -n 's/^level=//p' "${SETTINGS}")" == off ]] || return 1
    if grep -E '^(switch|host-check-)' "${SETTINGS}"; then return 1; fi
  done <<'ROWS'
no final-off
final off
ROWS
}

# <row> → the system file, still at the level the halves bring back, in a state the readers cannot vouch for
set_unvouched() {
  case "$1" in
    open-file) chmod g+w "${SETTINGS}" ;;
    closed-folder) chmod 600 "${FOLDER}" ;;
    folder-elsewhere) mv "${FOLDER}" "${FOLDER}.real" && mkdir "${TOP}/empty" && ln -s empty "${FOLDER}" ;;
    folder-entry) /bin/chmod +a "everyone allow write" "${FOLDER}" ;;
    hidden-file) /bin/chmod +a "everyone deny readattr,readsecurity" "${SETTINGS}" ;;
    *) return 1 ;;
  esac
}

delete_unvouched() {
  case "$1" in
    open-file) chmod g-w "${SETTINGS}" ;;
    closed-folder) chmod 755 "${FOLDER}" ;;
    folder-elsewhere) rm -- "${FOLDER}" && rmdir "${TOP}/empty" && mv "${FOLDER}.real" "${FOLDER}" ;;
    folder-entry) /bin/chmod -N "${FOLDER}" ;;
    hidden-file) /bin/chmod -N "${SETTINGS}" ;;
    *) return 1 ;;
  esac
}

@test "an off is never called final while a system file nobody can vouch for may still hold the old level" {
  local copy="${BATS_TEST_TMPDIR}/copy" row states=(open-file folder-elsewhere) act want
  [[ "${ACCOUNT}" -eq 0 ]] || states+=(closed-folder)
  [[ "$(/usr/bin/uname -s)" != Darwin ]] || states+=(folder-entry hidden-file)
  for row in "${states[@]}"; do
    for act in off final-off; do
      want=0
      [[ "${act}" == off ]] || want=4
      set_state deny own
      cp -Rp "${HALVES}/." "${copy}"
      set_unvouched "${row}"
      run act no "${act}"
      delete_unvouched "${row}"
      [[ "${status}" -eq "${want}" && "${output}" == *"not final"*"copy"* && "${output}" != *"off is final"* && ! -s "${STEPS}" ]] || {
        echo "${row}, ${act}: exit ${status}: ${output}"
        return 1
      }
      assert_answer "${row}, ${act}" "${OFF}" || return 1
      # what the words warn of
      cp -p "${copy}/"* "${HALVES}/"
      assert_answer "${row}, ${act}, repaired and the copy put back" "deny 16145 0 off" || return 1
    done
  done
}

@test "a system file in another letter case is lowered where the disk opens it all the same" {
  set_state deny own
  mv "${SETTINGS}" "${FOLDER}/Answer-Settings"
  [[ -e "${SETTINGS}" ]] || skip "letter case counts on this disk"
  act_ok no final-off || return 1
  [[ "$(sed -n 's/^level=//p' "${SETTINGS}")" == off ]]
}

@test "following the port replaces a file nobody can vouch for by one that a copy brings nothing back from" {
  local copy="${BATS_TEST_TMPDIR}/copy"
  set_state deny own
  cp -Rp "${HALVES}/." "${copy}"
  chmod g+w "${SETTINGS}"
  act_ok port port || return 1
  cp -p "${copy}/"* "${HALVES}/"
  assert_answer "the copy put back" "${OFF}" || return 1
  run act no final-off
  [[ "${status}" -eq 0 && "${output}" == *"off is final"* ]]
}

@test "a final off whose administrator step writes nothing stays a plain off and says so, whatever the step reports" {
  local before result
  for result in 1 0; do
    set_state deny own
    before="$(cat "${SETTINGS}")"
    STEP_PRELUDE="exit ${result}"
    run act no final-off
    [[ "${status}" -eq 5 && "$(cat "${SETTINGS}")" == "${before}" && "${output}" == *"copy"* && "${output}" != *"off is final"* ]] || {
      echo "the step reports ${result}: exit ${status}: ${output}"
      return 1
    }
    assert_answer "half of a final off" "${OFF}" || return 1
  done
}

@test "a final off with nothing left to lower asks for no password and is final" {
  local row
  for row in no-folder no-file lowered; do
    case "${row}" in
      no-file) mkdir -m 755 "${FOLDER}" ;;
      lowered) set_state deny own && act_ok no final-off || return 1 ;;
      *) ;;
    esac
    : >"${STEPS}"
    act_ok no final-off || return 1
    [[ ! -s "${STEPS}" && "${output}" == *"off is final"* && "${output}" != *"copy"*"not final"* ]] || {
      echo "${row}: ${output}"
      return 1
    }
  done
}

@test "every act runs under the entry point's strict shell without tripping it" {
  local row
  strict_act() {
    set -Eeuo pipefail
    IFS=$'\n\t'
    trap 'echo tripped' ERR
    local rc=0
    act "$@" || rc=$?
    exit "${rc}"
  }
  for row in "on on deny" "port port" "no off" "no final-off"; do
    PORT=$((PORT + 1))
    IFS=' ' read -r -a row <<<"${row}"
    run strict_act "${row[@]}"
    [[ "${status}" -eq 0 && "${output}" != *tripped* ]] || {
      echo "${row[*]}: exit ${status}: ${output}"
      return 1
    }
  done
}

@test "a final off is refused to an agent and without a terminal once the plain off is done" {
  set_state deny own
  IS_TERMINAL=false
  run act no final-off
  [[ "${status}" -eq 4 && ! -s "${STEPS}" ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  assert_answer "the plain half of it" "${OFF}"
}

@test "the port is the one loopback port the monitor's own service listens on" {
  local job listing want got rows=0
  # shellcheck disable=SC2317
  /usr/bin/env() {
    case "$*" in
      "-i /bin/launchctl print gui/${ACCOUNT}/com.glass-atrium.monitor") [[ -n "${job}" ]] && printf 'gui/x = {\n\tstate = running\n\t%b\n}\n' "${job}" ;;
      "-i /usr/sbin/lsof -nP -a -p 4242 -iTCP -sTCP:LISTEN -Fn") printf '%b' "${listing}" ;;
      *) return 97 ;;
    esac
  }
  while IFS='|' read -r job listing want; do
    got="$(_ga_queue_answer_get_port "${ACCOUNT}")" || got=refused
    [[ "${got}" == "${want}" ]] || {
      echo "service '${job}', listening '${listing}': expected ${want}, got ${got}"
      return 1
    }
    rows=$((rows + 1))
  done <<'ROWS'
pid = 4242|p4242\nf3\nn127.0.0.1:16145\n|16145
pid = 4242|p4242\nf3\nn192.168.0.10:16146\nf4\nn127.0.0.1:17000\n|17000
pid = 4242|p4242\nf3\nn127.0.0.1:16145\nf4\nn127.0.0.1:9229\n|refused
pid = 4242|p4242\nf3\nn192.168.0.10:16146\n|refused
pid = 4242||refused
state = waiting|p4242\nf3\nn127.0.0.1:16145\n|refused
|p4242\nf3\nn127.0.0.1:16145\n|refused
ROWS
  [[ "${rows}" -eq 7 ]]
}

# The command's own answer in a shell of its own: what it hands to the act, one argument a line.
# shellcheck disable=SC2016  # expanded by the child shell
readonly SHOW_PRODUCTION='source "$1"; shift
  _ga_queue_answer_run() { printf "%s\n" "$@"; declare -f _ga_queue_answer_sudo; }
  ga_queue_answer_main "$@"'

# shellcheck disable=SC2016  # expanded by the child shell
readonly FAKE_SYSTEM='/usr/bin/env() {
    case "$*" in
      "-i /usr/bin/uname -s") printf "%s\n" "${REPORTED_SYSTEM}" ;;
      "-i /usr/bin/id -u") echo "${REPORTED_UID:-4242}" ;;
      "-i /usr/bin/id -P") echo "tester:********:4242:20::0:0:Test Account:/Users/tester:/bin/zsh" ;;
      *) return 1 ;;
    esac
  }'

@test "no variable, exported function or argument moves the system folder, the account's half or the administrator step" {
  local name steer=() plain steered expected
  while read -r name; do steer+=("${name}=${BATS_TEST_TMPDIR}"); done \
    < <(grep -ohE '[A-Za-z_][A-Za-z0-9_]*' "${LIB}" "${GA}/hooks/lib/permission-answer.sh" | grep -vx BASH_SOURCE | sort -u)
  steer+=(HOME="${BATS_TEST_TMPDIR}" GA_ROOT="${BATS_TEST_TMPDIR}" GA_DATA_ROOT="${BATS_TEST_TMPDIR}" OSTYPE=linux LC_ALL=C
    REPORTED_SYSTEM=Darwin REPORTED_UID=4242)
  expected="$(printf '%s\n' on deny 0 4242 /Users/tester/.glass-atrium/data/queue-answer \
    /private/etc/glass-atrium/answer-settings / /private /private/etc /private/etc/glass-atrium)"
  plain="$(REPORTED_SYSTEM=Darwin bash -c "${FAKE_SYSTEM}; ${SHOW_PRODUCTION}" _ "${LIB}" on deny)"
  # shellcheck disable=SC2317
  _ga_queue_answer_sudo() { echo steered; }
  export -f _ga_queue_answer_sudo
  steered="$(/usr/bin/env "${steer[@]}" PATH="${PATH}" bash -c "${FAKE_SYSTEM}; ${SHOW_PRODUCTION}" _ "${LIB}" on deny)"
  [[ "${plain}" == "${expected}"$'\n'* && "${plain}" == *"/usr/bin/sudo"* && "${steered}" == "${plain}" ]] || {
    printf '%s\n' "expected: ${expected}" "plain: ${plain}" "steered: ${steered}"
    return 1
  }
}

@test "without the reader the command does not start, whatever the environment says in its place" {
  mkdir -p "${BATS_TEST_TMPDIR}/copy/lib"
  cp "${LIB}" "${BATS_TEST_TMPDIR}/copy/lib/"
  # shellcheck disable=SC2016  # expanded by the child shell
  run env ANSWER_SETTINGS_SYSTEM=Darwin ANSWER_SETTINGS_FILE="${SETTINGS}" bash -c 'source "$1"; echo "loaded: $?"; declare -F' \
    _ "${BATS_TEST_TMPDIR}/copy/lib/ga-queue-answer.sh"
  [[ "${output}" == *"loaded: 1"* && "${output}" != *"declare -f"*ga_queue_answer* ]] || {
    echo "${output}"
    return 1
  }
}

@test "on every system but macOS each act says that it does nothing there, and does nothing" {
  local act
  for act in "on deny" "on deny-and-allow" port off final-off; do
    # shellcheck disable=SC2086  # word-split on purpose: each row is an argument list
    REPORTED_SYSTEM=Linux run bash -c "${FAKE_SYSTEM}; ${SHOW_PRODUCTION}" _ "${LIB}" ${act}
    [[ "${status}" -eq 3 && "${output}" == "queue-answer: "*"only on macOS"*"nothing was changed" ]] || {
      echo "${act}: exit ${status}: ${output}"
      return 1
    }
  done
}

@test "the command does not run as the system account" {
  REPORTED_SYSTEM=Darwin REPORTED_UID=0 run bash -c "${FAKE_SYSTEM}; ${SHOW_PRODUCTION}" _ "${LIB}" on deny
  [[ "${status}" -eq 4 && "${output}" == *"without sudo"* ]]
}

@test "anything but the four acts in their exact form is a usage error, through the entry point too" {
  local row
  for row in "" on "on off" "on allow" "on deny 16145" "port 16200" "off now" "off --final" "final-off deny" final help; do
    # shellcheck disable=SC2086  # word-split on purpose: each row is an argument list
    REPORTED_SYSTEM=Darwin run bash -c "${FAKE_SYSTEM}; ${SHOW_PRODUCTION}" _ "${LIB}" ${row}
    [[ "${status}" -eq 2 && "${output}" == "usage: glass-atrium queue-answer"* ]] || {
      echo "'${row}': exit ${status}: ${output}"
      return 1
    }
  done
  HOME="${BATS_TEST_TMPDIR}" run bash "${GA}/glass-atrium" queue-answer "on off"
  [[ "${status}" -eq 2 && "${output}" == "usage: glass-atrium queue-answer"* ]] || {
    echo "through the entry point: exit ${status}: ${output}"
    return 1
  }
}

@test "the entry point's help names the command and its acts" {
  HOME="${BATS_TEST_TMPDIR}" run bash "${GA}/glass-atrium" --help
  [[ "${status}" -eq 0 && "${output}" == *"glass-atrium queue-answer on <deny | deny-and-allow> | port | off | final-off"* ]]
}
