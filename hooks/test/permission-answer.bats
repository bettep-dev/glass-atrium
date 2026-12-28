#!/usr/bin/env bats
# permission-answer.bats — the hook side's reader of the answer settings answers off for everything but a well-formed
# file in a chain of folders only the system account can write, matched by the account's own half.
#
# The settings and the halves are the examples the monitor's reader is held to as well (examples.tsv lists each).
# Hermetic: every row reads a scratch folder, with the test account standing in for the system account. What the
# production entry hands to the judgment is recorded, not judged; nothing is written outside BATS_TEST_TMPDIR.

bats_require_minimum_version 1.5.0

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

LIB="${BATS_TEST_DIRNAME}/../lib/permission-answer.sh"
EXAMPLES="${BATS_TEST_DIRNAME}/../../monitor/test/fixtures/answer-settings"

setup() {
  # shellcheck source=hooks/lib/permission-answer.sh
  source "${LIB}"
  ACCOUNT="$(/usr/bin/id -u)"
  TOP="${BATS_TEST_TMPDIR}/system"
  FOLDER="${TOP}/glass-atrium"
  SETTINGS="${FOLDER}/answer-settings"
  HALVES="${BATS_TEST_TMPDIR}/halves"
  mkdir -m 755 "${TOP}" "${FOLDER}"
  set_example host-check own
}

# <settings> <half> → that example in the scratch folder, with the owner and mode the owner command gives it
set_example() {
  if ga_guard_path "${HALVES}"; then rm -rf -- "${HALVES:?}"; fi
  mkdir -m 700 "${HALVES}"
  cp "${EXAMPLES}/$1.txt" "${SETTINGS}"
  cp "${EXAMPLES}/halves/$2/"* "${HALVES}/"
  chmod 644 "${SETTINGS}"
  chmod 600 "${HALVES}/"*
}

# [system uid] [account uid] → the answer as one line, in the columns of examples.tsv
read_answer() {
  local keys
  set_answer_settings_from "${1:-${ACCOUNT}}" "${2:-${ACCOUNT}}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  keys="$(printf '%s' "${ANSWER_SETTINGS_KEYS}" | wc -l)"
  printf '%s %s %s %s\n' "${ANSWER_SETTINGS_LEVEL}" "${ANSWER_SETTINGS_PORT:--}" "${keys//[[:space:]]/}" \
    "${ANSWER_SETTINGS_CHECK_DATE:-off}"
}

readonly OFF="off - 0 off"
readonly ON="deny-and-allow 16145 1 2026-03-14"

# <row name> <expected> <answer> → fails naming the row
assert_answer() {
  [[ "$3" == "$2" ]] || {
    echo "$1: expected '$2', answered '$3'"
    return 1
  }
}

@test "every shared example gets the answer its row states" {
  local settings half level port keys check rows=0
  while IFS=$'\t' read -r settings half level port keys check; do
    [[ "${settings}" != "#"* ]] || continue
    set_example "${settings}" "${half}"
    assert_answer "${settings} with ${half}" "${level} ${port} ${keys} ${check}" "$(read_answer)" || return 1
    rows=$((rows + 1))
  done <"${EXAMPLES}/examples.tsv"
  [[ "${rows}" -gt 0 ]] || return 1
}

@test "letter case counts for a caller that ignores it, and the caller goes on ignoring it" {
  local settings half _ rows=0
  shopt -s nocasematch
  while IFS=$'\t' read -r settings half _; do
    set_example "${settings}" "${half}"
    assert_answer "${settings} with ${half}" "${OFF}" "$(read_answer)" || return 1
    rows=$((rows + 1))
  done < <(grep '^[^#]*-uppercase' "${EXAMPLES}/examples.tsv")
  [[ "${rows}" -gt 0 ]] || return 1
  set_example host-check own
  assert_answer "the form's own case" "${ON}" "$(read_answer)" || return 1
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  shopt -q nocasematch
}

@test "every example file and every half stands in a row" {
  local file name
  for file in "${EXAMPLES}"/*.txt; do
    name="${file##*/}"
    grep -q "^${name%.txt}"$'\t' "${EXAMPLES}/examples.tsv" || {
      echo "no row for ${name}"
      return 1
    }
  done
  for file in "${EXAMPLES}"/halves/*; do
    grep -q $'^[^#\t]*\t'"${file##*/}"$'\t' "${EXAMPLES}/examples.tsv" || {
      echo "no row for the half ${file##*/}"
      return 1
    }
  done
}

@test "the keys and the digest of the check's files come back as the file holds them" {
  set_example keys-active-and-pending own
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  [[ "${ANSWER_SETTINGS_KEYS}" == "$(sed -n 's/^key=//p' "${SETTINGS}")"$'\n' ]] || return 1
  set_example host-check own
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  [[ "${ANSWER_SETTINGS_CHECK_FILES}" == "$(sed -n 's/^host-check-files=//p' "${SETTINGS}")" ]]
}

@test "a settings file cut off at any byte reads as off" {
  local text length
  text="$(cat "${EXAMPLES}/host-check.txt")"$'\n'
  for ((length = 0; length < ${#text}; length++)); do
    printf '%s' "${text:0:length}" >"${SETTINGS}"
    assert_answer "the first ${length} bytes" "${OFF}" "$(read_answer)" || return 1
  done
  printf '%s' "${text}" >"${SETTINGS}"
  assert_answer "the whole file" "${ON}" "$(read_answer)"
}

@test "a settings file or folder of another account reads as off" {
  assert_answer "the account's own" "${ON}" "$(read_answer)" || return 1
  assert_answer "file and folders of another account" "${OFF}" "$(read_answer "$((ACCOUNT + 1))")" || return 1
  # / belongs to the system account, the scratch file to the test account: one of the two is always wrong
  set_answer_settings_from 0 "${ACCOUNT}" "${HALVES}" "${SETTINGS}" /
  assert_answer "only the file of another account" off "${ANSWER_SETTINGS_LEVEL}" || return 1
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" /
  assert_answer "only a folder of another account" off "${ANSWER_SETTINGS_LEVEL}"
}

@test "write access for group or others on the file or a folder above it reads as off" {
  local mode path
  for path in "${SETTINGS}" "${FOLDER}" "${TOP}"; do
    for mode in g+w o+w; do
      chmod "${mode}" "${path}"
      assert_answer "${mode} on ${path##*/}" "${OFF}" "$(read_answer)" || return 1
      chmod "${mode/+/-}" "${path}"
    done
  done
  assert_answer "no such access" "${ON}" "$(read_answer)"
}

@test "an access list entry on the file or a folder reads as off, also behind an attribute" {
  [[ "$(/usr/bin/uname -s)" == Darwin ]] || skip "access lists of this form are macOS's own"
  local path entry
  for path in "${SETTINGS}" "${FOLDER}" "${TOP}"; do
    for entry in "everyone allow write" "everyone deny delete"; do
      /bin/chmod +a "${entry}" "${path}"
      assert_answer "${entry} on ${path##*/}" "${OFF}" "$(read_answer)" || return 1
      /usr/bin/xattr -w com.example.note 1 "${path}"
      assert_answer "${entry} behind an attribute on ${path##*/}" "${OFF}" "$(read_answer)" || return 1
      /bin/chmod -N "${path}"
      assert_answer "the attribute alone on ${path##*/}" "${ON}" "$(read_answer)" || return 1
      /usr/bin/xattr -d com.example.note "${path}"
    done
  done
}

# <path> → a link there to <path>.real that differs from a real file in the listing's type letter alone: no access for
# others, and a target text as long as the file, since a link's listed size is the length of that text
set_link() {
  local target="${1##*/}.real" length=64 slashes
  [[ ! -f "$1.real" ]] || length="$(wc -c <"$1.real")"
  printf -v slashes '%*s' "$((length - ${#target} - 1))" ''
  (umask 077 && ln -s ".${slashes// //}${target}" "$1")
}

@test "a symbolic link in place of the file, a folder or a half reads as off" {
  local path
  for path in "${SETTINGS}" "${FOLDER}" "${TOP}" "${HALVES}/switch"; do
    mv "${path}" "${path}.real"
    set_link "${path}"
    [[ -e "${path}" ]] || return 1
    assert_answer "a link at ${path##*/}" "${OFF}" "$(read_answer)" || return 1
    rm -- "${path}"
    mv "${path}.real" "${path}"
  done
  assert_answer "no link" "${ON}" "$(read_answer)"
}

@test "a settings file replaced between its listing and its reading reads as off" {
  # shellcheck disable=SC2317  # called by the library, in place of the program
  /usr/bin/env() {
    command /usr/bin/env "$@" || return
    [[ "${!#}" != "${SETTINGS}" ]] || cp "${EXAMPLES}/deny.txt" "${SETTINGS}"
  }
  assert_answer "another good file, of another size" "${OFF}" "$(read_answer)" || return 1
  assert_answer "that file, listed and read" "deny 16145 0 off" "$(read_answer)"
}

@test "an absent, unreadable or non-regular settings file reads as off" {
  [[ "${ACCOUNT}" -ne 0 ]] || skip "root reads a file of mode 000"
  chmod 000 "${SETTINGS}"
  assert_answer "unreadable" "${OFF}" "$(read_answer)" || return 1
  mv "${SETTINGS}" "${SETTINGS}.unreadable"
  assert_answer "absent" "${OFF}" "$(read_answer)" || return 1
  mkdir -m 755 "${SETTINGS}"
  assert_answer "a folder" "${OFF}" "$(read_answer)" || return 1
  rmdir "${SETTINGS}"
  mkfifo -m 644 "${SETTINGS}"
  assert_answer "a pipe" "${OFF}" "$(read_answer)"
}

@test "a second name for the settings file changes nothing" {
  ln "${SETTINGS}" "${BATS_TEST_TMPDIR}/second-name"
  assert_answer "two names" "${ON}" "$(read_answer)"
}

@test "a half open to others, or of another account, switches off what it stands for" {
  local mode
  for mode in 640 620 604 602; do
    chmod "${mode}" "${HALVES}/switch"
    assert_answer "switch at ${mode}" "${OFF}" "$(read_answer)" || return 1
  done
  chmod 600 "${HALVES}/switch"
  chmod 644 "${HALVES}/host-check-switch"
  assert_answer "host-check-switch at 644" "deny-and-allow 16145 1 off" "$(read_answer)" || return 1
  assert_answer "another account's halves" "${OFF}" "$(read_answer "${ACCOUNT}" "$((ACCOUNT + 1))")"
}

@test "an earlier answer does not outlive a read that ends in off" {
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  [[ "${ANSWER_SETTINGS_LEVEL}" == deny-and-allow ]] || return 1
  set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}.absent" "${TOP}" "${FOLDER}"
  [[ "${ANSWER_SETTINGS_LEVEL}${ANSWER_SETTINGS_PORT}${ANSWER_SETTINGS_KEYS}${ANSWER_SETTINGS_CHECK_DATE}${ANSWER_SETTINGS_CHECK_FILES}" == off ]]
}

@test "an answer of off names what it failed at, and nothing when the file itself says off" {
  local name settings half change want
  while IFS='|' read -r name settings half change want; do
    set_example "${settings}" "${half}"
    case "${change}" in
      open) chmod g+w "${SETTINGS}" ;;
      absent) mv "${SETTINGS}" "${SETTINGS}.away" ;;
      no-half) mv "${HALVES}/switch" "${HALVES}/away" ;;
      # the form the owner's command writes: no digest of a half nobody needs
      says-off) perl -ni -e 's/^level=.*/level=off/; print unless /^switch=/' "${SETTINGS}" && mv "${HALVES}/switch" "${HALVES}/away" ;;
      *) ;;
    esac
    set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
    assert_answer "${name}" "${want}" "${ANSWER_SETTINGS_LEVEL} ${ANSWER_SETTINGS_FAULT:-none}" || return 1
  done <<'ROWS'
a file its group can write|deny|own|open|off file
no file|deny|own|absent|off file
no half|deny|own|no-half|off half
a file that says off, with no half|deny|own|says-off|off none
an answer that is on, behind those|deny|own|none|deny none
ROWS
}

@test "programs planted first in the search path are not run" {
  local bin="${BATS_TEST_TMPDIR}/bin" name
  mkdir "${bin}"
  for name in env ls id uname shasum sha256sum stat cat; do
    printf '#!/bin/sh\n: >"%s"\n' "${BATS_TEST_TMPDIR}/planted-ran" >"${bin}/${name}"
    chmod +x "${bin}/${name}"
  done
  PATH="${bin}:${PATH}" set_answer_settings_from "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  PATH="${bin}:${PATH}" set_permission_answer_settings
  [[ ! -e "${BATS_TEST_TMPDIR}/planted-ran" ]]
}

# The production entry's own answer, then what it hands to the judgment, one argument a line; run in a shell of its own.
# shellcheck disable=SC2016  # expanded by the child shell
readonly SHOW_PRODUCTION='source "$1"; shift
  set_permission_answer_settings "$@"
  printf "%s|" "${ANSWER_SETTINGS_LEVEL}" "${ANSWER_SETTINGS_PORT}" "${ANSWER_SETTINGS_KEYS}" "${ANSWER_SETTINGS_CHECK_DATE}"
  set_answer_settings_from() { printf "\n%s" "$@"; }
  set_permission_answer_settings "$@"'

# <account uid> <home> → what the production entry has to hand over
get_production_arguments() {
  printf '\n%s' 0 "$1" "$2/.glass-atrium/data/queue-answer" /private/etc/glass-atrium/answer-settings \
    / /private /private/etc /private/etc/glass-atrium
}

@test "neither the environment nor an argument moves what the production entry reads" {
  local home="${BATS_TEST_TMPDIR}/home" expected="" plain steered name steer=()
  mkdir -p "${home}/.glass-atrium/data/queue-answer"
  cp -p "${HALVES}/"* "${home}/.glass-atrium/data/queue-answer/"
  [[ "$(/usr/bin/uname -s)" != Darwin ]] || expected="$(get_production_arguments "${ACCOUNT}" "$(/usr/bin/id -P | cut -d: -f9)")"
  # every word of the library as a variable, so that no name it could read is left out
  while read -r name; do steer+=("${name}=${home}"); done < <(grep -oE '[A-Za-z_][A-Za-z0-9_]*' "${LIB}" | sort -u)
  steer+=(HOME="${home}" GA_ROOT="${home}/.glass-atrium" GA_DATA_ROOT="${home}/.glass-atrium" USER=nobody LOGNAME=nobody
    EUID=0 UID=0 OSTYPE=darwin _PERMISSION_ANSWER_LOADED=1 ANSWER_SETTINGS_FILE="${SETTINGS}"
    ANSWER_SETTINGS_FOLDERS="${FOLDER}" ANSWER_SETTINGS_SYSTEM=Darwin ANSWER_SETTINGS_LEVEL=deny LC_ALL=C)
  plain="$(bash -c "${SHOW_PRODUCTION}" _ "${LIB}")"
  steered="$(env "${steer[@]}" bash -c "${SHOW_PRODUCTION}" _ "${LIB}" \
    "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}")"
  [[ "${plain#*|*|*|*|}" == "${expected}" && "${steered}" == "${plain}" ]] || {
    printf '%s\n' "expected: ${expected}" "plain: ${plain}" "steered: ${steered}"
    return 1
  }
}

@test "the production entry judges the fixed path on macOS and nothing on any other system" {
  local system expected answered fake
  # shellcheck disable=SC2016  # expanded by the child shell
  fake='/usr/bin/env() {
    case "$*" in
      "-i /usr/bin/uname -s") printf "%s\n" "${REPORTED_SYSTEM}" ;;
      "-i /usr/bin/id -u") echo 4242 ;;
      "-i /usr/bin/id -P") echo "tester:********:4242:20::0:0:Test Account:/Users/tester:/bin/zsh" ;;
      *) return 1 ;;
    esac
  }'
  for system in Darwin Linux ""; do
    expected=""
    [[ "${system}" != Darwin ]] || expected="$(get_production_arguments 4242 /Users/tester)"
    answered="$(REPORTED_SYSTEM="${system}" bash -c "${fake}; ${SHOW_PRODUCTION}" _ "${LIB}")"
    assert_answer "on '${system}'" "off||||${expected}" "${answered}" || return 1
  done
}

@test "an account whose home folder cannot be asked for has no half, on the one system the settings are read on" {
  local system want answered
  while IFS='|' read -r system want; do
    # shellcheck disable=SC2016  # expanded by the child shell
    answered="$(REPORTED_SYSTEM="${system}" bash -c '/usr/bin/env() { [[ "$*" == *uname* ]] && printf "%s\n" "${REPORTED_SYSTEM}"; }
      source "$1"; set_permission_answer_settings; printf "%s %s" "${ANSWER_SETTINGS_LEVEL}" "${ANSWER_SETTINGS_FAULT:-none}"' _ "${LIB}")"
    assert_answer "on ${system}" "${want}" "${answered}" || return 1
  done <<'ROWS'
Darwin|off half
Linux|off none
ROWS
}

@test "a strict caller outlives an answer of off, and gets no output from it" {
  chmod o+w "${SETTINGS}"
  # shellcheck disable=SC2016  # expanded by the child shell
  run --separate-stderr bash -c 'set -Eeuo pipefail; IFS=$'\''\n\t'\''; trap "echo trapped" ERR; source "$1"; source "$1"; shift
    set_permission_answer_settings >/dev/null; set_answer_settings_from "$@"; [[ "${ANSWER_SETTINGS_LEVEL}" == off ]]; chmod o-w "$4"
    set_answer_settings_from "$@"; echo "after: ${ANSWER_SETTINGS_LEVEL}"' \
    _ "${LIB}" "${ACCOUNT}" "${ACCOUNT}" "${HALVES}" "${SETTINGS}" "${TOP}" "${FOLDER}"
  [[ "${status}" -eq 0 && "${output}" == "after: deny-and-allow" && -z "${stderr}" ]] || {
    echo "exit ${status}: ${output} ${stderr}"
    return 1
  }
}
