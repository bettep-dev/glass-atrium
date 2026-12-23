#!/usr/bin/env bash
# permission-answer.sh — the hook side's reader of the answer settings: whether the owner may answer a waiting
# permission prompt from the Queue page, at which level, and with which unlock keys. It reads and judges only:
# whatever it cannot vouch for reads as off, and it never decides a permission.
#
# The form, read alike by every reader (examples: monitor/test/fixtures/answer-settings/examples.tsv).
# One file, ANSWER_SETTINGS_FILE, at most ANSWER_SETTINGS_MAX_BYTES bytes, these lines in this order,
# each ended by one LF, with no other byte before, between or after them:
#   version=1
#   port=<1 to 65535, no leading zero>               the monitor's port; there is no default
#   level=<deny | deny-and-allow>                    any other word is off; the switched-off form is level=off
#   switch=<digest>                                  of the value in the account's half `switch`; none when off
#   host-check-date=<YYYY-MM-DD, real day 2000-2099> the host check's place: these three lines, or none of them
#   host-check-files=<digest>                        and the check is off
#   host-check-switch=<digest>                       of the value in the account's half `host-check-switch`
#   key=<pending | active> <credential id> <key>     any number, no id twice; pending = has not unlocked once yet
#   end                                              so a file cut short at any byte is malformed
# digest: SHA-256, 64 lowercase hex characters. credential id: 16 to 1023 bytes, base64url without padding.
# key: a P-256 public key, uncompressed point, as SubjectPublicKeyInfo DER in base64. Both in their one canonical spelling.
# The file and every folder from / down to it: owned by the system account, no symbolic link, no write access for
# group or others, no access list entry. Link count, times and attributes are never judged: any account can move them.
# A half: a file in ~/.glass-atrium/data/queue-answer holding 64 lowercase hex characters and one LF, the account's
# own, no symbolic link, no access for anyone else. Its digest is taken over the 64 characters. A half that is missing
# or does not match switches off what it stands for: `switch` everything, `host-check-switch` the host check alone.
# macOS only: the fixed path is the real one behind /etc there, and every other system reads as off.
#
# System programs by absolute path with an empty environment. Bash 3.2+ (macOS stock).

# An inherited _PERMISSION_ANSWER_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _PERMISSION_ANSWER_LOADED 2>/dev/null || true
# shellcheck disable=SC2317  # source-context-unaware false positive on this double-source guard
if [[ -n "${_PERMISSION_ANSWER_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _PERMISSION_ANSWER_LOADED=1

readonly ANSWER_SETTINGS_FILE=/private/etc/glass-atrium/answer-settings
readonly ANSWER_SETTINGS_FOLDERS=(/ /private /private/etc /private/etc/glass-atrium)
readonly ANSWER_SETTINGS_MAX_BYTES=8192
readonly ANSWER_SETTINGS_HALVES=.glass-atrium/data/queue-answer # under the account's home folder
readonly ANSWER_SETTINGS_HALF_BYTES=65

# One listed line's mode field; an access list entry's own line, and the + that marks one, fit none of these.
readonly ANSWER_SETTINGS_FOLDER_MODE='^d[r-][w-][xsS-][r-]-[xsS-][r-]-[xtT-][@.]?$'
readonly ANSWER_SETTINGS_FILE_MODE='^-[r-][w-][xsS-][r-]-[xsS-][r-]-[xtT-][@.]?$'
readonly ANSWER_SETTINGS_HALF_MODE='^-[r-][w-][x-]------[@.]?$'

readonly ANSWER_SETTINGS_DIGEST='^[0-9a-f]{64}$'
# the last character of a group of two or three holds bits outside the bytes: only their zero form is canonical
readonly ANSWER_SETTINGS_KEY_ID='^([A-Za-z0-9_-]{4})*([A-Za-z0-9_-][AQgw]|[A-Za-z0-9_-]{2}[AEIMQUYcgkosw048])?$'
readonly ANSWER_SETTINGS_KEY_ID_MIN=22
readonly ANSWER_SETTINGS_KEY_ID_MAX=1364
# the fixed DER bytes name the curve and the uncompressed point; its 64 bytes follow
readonly ANSWER_SETTINGS_KEY_PUBLIC='^MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE[A-Za-z0-9+/]{85}[AQgw]==$'

# never OSTYPE, which the environment can set
ANSWER_SETTINGS_SYSTEM="$(/usr/bin/env -i /usr/bin/uname -s 2>/dev/null)" || ANSWER_SETTINGS_SYSTEM=""
readonly ANSWER_SETTINGS_SYSTEM

# set_permission_answer_settings — reads the settings by their fixed path and sets the answer:
#   ANSWER_SETTINGS_LEVEL        off, deny or deny-and-allow; everything below is empty when off
#   ANSWER_SETTINGS_PORT         the monitor's port
#   ANSWER_SETTINGS_KEYS         one "<pending|active> <credential id> <public key>" line per key
#   ANSWER_SETTINGS_CHECK_DATE   the day the host check was switched on, empty when it is off
#   ANSWER_SETTINGS_CHECK_FILES  the digest of the host check's files, empty when it is off
# Takes no argument and reads no variable of the environment. Always status 0.
# Precondition: the calling hook's shell ran no start-up file and took no exported function from its environment.
# Either can stand in for read, printf or readonly here, and a sourced library cannot undo that.
set_permission_answer_settings() {
  local home uid
  delete_answer_settings
  [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]] || return 0
  home="$(get_answer_settings_home)"
  [[ "${home}" == /* ]] || return 0
  uid="$(/usr/bin/env -i /usr/bin/id -u 2>/dev/null)" || return 0
  set_answer_settings_from 0 "${uid}" "${home}/${ANSWER_SETTINGS_HALVES}" "${ANSWER_SETTINGS_FILE}" "${ANSWER_SETTINGS_FOLDERS[@]}"
}

# set_permission_report_port — sets ANSWER_SETTINGS_PORT, and nothing else, to the port the settings file states: a
# report of a waiting prompt carries no answer, so neither the level nor a half is asked. Empty when the file cannot be
# vouched for. Always status 0; the precondition above holds here too.
set_permission_report_port() {
  local port="" switch_digest="" check_digest=""
  delete_answer_settings
  [[ "${ANSWER_SETTINGS_SYSTEM}" == Darwin ]] || return 0
  # shellcheck disable=SC2310  # the status is the verdict
  if set_answer_settings_stored 0 "${ANSWER_SETTINGS_FILE}" "${ANSWER_SETTINGS_FOLDERS[@]}"; then
    port="${ANSWER_SETTINGS_PORT}"
  fi
  delete_answer_settings
  ANSWER_SETTINGS_PORT="${port}"
}

# get_answer_settings_home — the account's home folder from the account database, never from HOME, which a project
# can set. Nothing where that database cannot be asked this way.
get_answer_settings_home() {
  local entry home=""
  entry="$(/usr/bin/env -i /usr/bin/id -P 2>/dev/null)" || return 0
  IFS=: read -r _ _ _ _ _ _ _ _ home _ <<<"${entry}"
  printf '%s\n' "${home}"
}

delete_answer_settings() {
  ANSWER_SETTINGS_LEVEL=off
  ANSWER_SETTINGS_PORT=""
  ANSWER_SETTINGS_KEYS=""
  delete_answer_settings_check
}

delete_answer_settings_check() {
  ANSWER_SETTINGS_CHECK_DATE=""
  ANSWER_SETTINGS_CHECK_FILES=""
}

# set_answer_settings_from <system uid> <account uid> <folder of the halves> <settings file> <folder>... —
# the judgment on the paths it is given, with letter case counting whatever the caller's nocasematch says.
# For set_permission_answer_settings, the owner's command and the suites alone.
set_answer_settings_from() {
  if shopt -q nocasematch; then
    shopt -u nocasematch
    set_answer_settings_judgment "$@"
    shopt -s nocasematch
  else
    set_answer_settings_judgment "$@"
  fi
}

# set_answer_settings_judgment — the judgment itself, on the arguments of set_answer_settings_from
set_answer_settings_judgment() {
  local system_uid="$1" account_uid="$2" halves="$3" file="$4" switch_digest="" check_digest=""
  shift 4
  # shellcheck disable=SC2310  # each status is a verdict
  if ! set_answer_settings_stored "${system_uid}" "${file}" "$@" \
    || [[ "${ANSWER_SETTINGS_LEVEL}" == off ]] \
    || ! is_answer_settings_half "${account_uid}" "${halves}/switch" "${switch_digest}"; then
    delete_answer_settings
    return 0
  fi
  # shellcheck disable=SC2310  # each status is a verdict
  if [[ -n "${check_digest}" ]] && ! is_answer_settings_half "${account_uid}" "${halves}/host-check-switch" "${check_digest}"; then
    delete_answer_settings_check
  fi
  return 0
}

# set_answer_settings_stored <system uid> <settings file> <folder>... — sets the answer to what the file states, whatever
# the halves say, and the caller's `switch_digest` and `check_digest`; status 1, and off, when it cannot be vouched for.
# A statement, not an answer: only the judgment above turns it into one.
set_answer_settings_stored() {
  local system_uid="$1" file="$2" text="" bytes=0 rest value
  local LC_ALL=C
  shift 2
  delete_answer_settings
  # shellcheck disable=SC2310  # each status is a verdict
  if ! is_answer_settings_path_safe "${system_uid}" "${ANSWER_SETTINGS_FOLDER_MODE}" "$@" \
    || ! set_answer_settings_text "${system_uid}" "${ANSWER_SETTINGS_FILE_MODE}" "${ANSWER_SETTINGS_MAX_BYTES}" "${file}" \
    || ! set_answer_settings_fields; then
    delete_answer_settings
    return 1
  fi
}

# is_answer_settings_path_safe <uid> <mode pattern> <path>... — every path belongs to <uid>, fits the pattern and
# carries no access list entry. Sets the caller's `bytes` to the size of the last one.
is_answer_settings_path_safe() {
  local uid="$1" pattern="$2" listing mode owner size flags=-ldn
  shift 2
  # macOS: each access list entry on a line of its own, since an attribute's @ hides the + that would mark them
  [[ "${ANSWER_SETTINGS_SYSTEM}" != Darwin ]] || flags=-lden
  listing="$(/usr/bin/env -i LC_ALL=C /bin/ls "${flags}" "$@" 2>/dev/null)" || return 1
  while IFS=' ' read -r mode _ owner _ size _; do
    [[ "${mode}" =~ ${pattern} && "${owner}" == "${uid}" ]] || return 1
    bytes="${size}"
  done <<<"${listing}"
}

# set_answer_settings_text <uid> <mode pattern> <max bytes> <file> — sets the caller's `text` to the whole file;
# status 1 when the file is not safe, is larger, holds a NUL or changes size meanwhile.
set_answer_settings_text() {
  local uid="$1" pattern="$2" max="$3" file="$4"
  text=""
  # shellcheck disable=SC2310  # the status is the verdict
  is_answer_settings_path_safe "${uid}" "${pattern}" "${file}" || return 1
  # limit: nothing here ends the wait on a pipe the account puts in a half's place after the listing
  # status 0 = the read stopped at a NUL or past the limit, not at the end of the file
  if { IFS= read -r -d '' -n "$((max + 1))" text <"${file}"; } 2>/dev/null; then return 1; fi
  [[ "${#text}" -eq "${bytes}" ]]
}

# set_answer_settings_fields — takes the caller's `text` apart into the answer and the caller's two digests;
# status 1 at the first line that is not the one due.
# shellcheck disable=SC2034  # the answer is read by the sourcing hook
set_answer_settings_fields() {
  rest="${text}"
  # shellcheck disable=SC2310  # each status is a verdict
  {
    set_answer_settings_value version && [[ "${value}" == 1 ]] || return 1
    set_answer_settings_value port && [[ "${value}" =~ ^[1-9][0-9]{0,4}$ ]] && ((value <= 65535)) || return 1
    ANSWER_SETTINGS_PORT="${value}"
    set_answer_settings_value level && [[ "${value}" == off || "${value}" == deny || "${value}" == deny-and-allow ]] || return 1
    ANSWER_SETTINGS_LEVEL="${value}"
    if [[ "${value}" != off ]]; then
      set_answer_settings_value switch && [[ "${value}" =~ ${ANSWER_SETTINGS_DIGEST} ]] || return 1
      switch_digest="${value}"
    fi
    if [[ "${rest}" == host-check-* ]]; then set_answer_settings_check || return 1; fi
    while set_answer_settings_value key; do
      is_answer_settings_key "${value}" || return 1
      ANSWER_SETTINGS_KEYS+="${value}"$'\n'
    done
  }
  [[ "${rest}" == $'end\n' ]]
}

# set_answer_settings_value <name> — moves the line "<name>=<value>" from the caller's `rest` to its `value`;
# status 1, and nothing moved, when another line comes next.
set_answer_settings_value() {
  [[ "${rest}" == "$1="*$'\n'* ]] || return 1
  value="${rest%%$'\n'*}"
  value="${value#*=}"
  rest="${rest#*$'\n'}"
}

# set_answer_settings_check — the host check's three lines, in the same way
# shellcheck disable=SC2034  # the answer is read by the sourcing hook
set_answer_settings_check() {
  # shellcheck disable=SC2310  # each status is a verdict
  {
    set_answer_settings_value host-check-date && is_answer_settings_day "${value}" || return 1
    ANSWER_SETTINGS_CHECK_DATE="${value}"
    set_answer_settings_value host-check-files && [[ "${value}" =~ ${ANSWER_SETTINGS_DIGEST} ]] || return 1
    ANSWER_SETTINGS_CHECK_FILES="${value}"
    set_answer_settings_value host-check-switch && [[ "${value}" =~ ${ANSWER_SETTINGS_DIGEST} ]] || return 1
  }
  check_digest="${value}"
}

# is_answer_settings_day <text> — a day the calendar has, in the form's years, where every fourth one is a leap year
is_answer_settings_day() {
  local year day
  [[ "$1" =~ ^20([0-9]{2})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$ ]] || return 1
  year="$((10#${BASH_REMATCH[1]}))"
  day="$((10#${BASH_REMATCH[3]}))"
  case "${BASH_REMATCH[2]}" in
    02) ((day <= 28 || (day == 29 && year % 4 == 0))) ;;
    04 | 06 | 09 | 11) ((day <= 30)) ;;
    *) return 0 ;;
  esac
}

# is_answer_settings_key <value> — a well-formed key whose id no key before it carries
is_answer_settings_key() {
  local state="${1%% *}" id="${1#* }" public="${1##* }"
  id="${id%% *}"
  [[ "$1" == "${state} ${id} ${public}" && ("${state}" == pending || "${state}" == active) ]] || return 1
  ((${#id} >= ANSWER_SETTINGS_KEY_ID_MIN && ${#id} <= ANSWER_SETTINGS_KEY_ID_MAX)) || return 1
  [[ "${id}" =~ ${ANSWER_SETTINGS_KEY_ID} && "${public}" =~ ${ANSWER_SETTINGS_KEY_PUBLIC} ]] || return 1
  [[ "${ANSWER_SETTINGS_KEYS}" != *" ${id} "* ]]
}

# is_answer_settings_half <uid> <file> <digest> — the half is safe and well-formed, and its value has that digest
is_answer_settings_half() {
  local text="" bytes=0 found
  local LC_ALL=C
  # shellcheck disable=SC2310  # the status is the verdict
  set_answer_settings_text "$1" "${ANSWER_SETTINGS_HALF_MODE}" "${ANSWER_SETTINGS_HALF_BYTES}" "$2" || return 1
  [[ "${text}" == *$'\n' && "${text%$'\n'}" =~ ${ANSWER_SETTINGS_DIGEST} ]] || return 1
  found="$(printf '%s' "${text%$'\n'}" | get_answer_settings_digest)" || return 1
  [[ "${found}" == "$3" ]]
}

# get_answer_settings_digest — the form's digest of standard input
get_answer_settings_digest() {
  local found hash=(/usr/bin/sha256sum)
  [[ -x "${hash[0]}" ]] || hash=(/usr/bin/shasum -a 256)
  found="$(/usr/bin/env -i LC_ALL=C "${hash[@]}" 2>/dev/null)" || return 1
  printf '%s\n' "${found%% *}"
}
