#!/usr/bin/env bats
# permission-unlock.bats — the challenge an owner's unlock signs: built by the written rule from the held call alone, and
# never the same for two different calls.
#
# The examples are the ones every builder of the challenge is held to (unlock-challenges.json).
# Hermetic: standard input and scratch files under BATS_TEST_TMPDIR alone.

bats_require_minimum_version 1.5.0

LIB="${BATS_TEST_DIRNAME}/../lib/permission-unlock.sh"
EXAMPLES="${BATS_TEST_DIRNAME}/../../monitor/test/fixtures/unlock-challenges.json"

readonly CALL=3d9a6f04-71be-4c52-9e0d-5b8f12c7a6e3
readonly DIGEST=cbed895fffa8942a62c85e6b1b7ed2331f620f8eb4d54d73470fd93ac26e2625
readonly RANDOM_PART=5e1f0c9ab7d24836e2705fbb91c4d83a6f1e0d72c95b48a3fe60179c2ad4b885

setup() {
  # shellcheck source=hooks/lib/permission-unlock.sh
  source "${LIB}"
}

# <row number> → the example in the variables name, call, random, encoded, challenge (none = null) and digest, its message in MESSAGE
set_example() {
  local row
  MESSAGE="${BATS_TEST_TMPDIR}/message"
  row="$(jq -c ".challenges[$1]" "${EXAMPLES}")"
  name="$(jq -r .name <<<"${row}")"
  call="$(jq -r .call <<<"${row}")"
  random="$(jq -r .random <<<"${row}")"
  encoded="$(jq -r '.encoded // "none"' <<<"${row}")"
  challenge="$(jq -r '.challenge // "none"' <<<"${row}")"
  jq -r .base64 <<<"${row}" | /usr/bin/openssl base64 -d -A >"${MESSAGE}"
  digest="$(/usr/bin/openssl dgst -sha256 <"${MESSAGE}")"
  digest="${digest##* }"
}

# <function> → what it prints for the example, "none" when it prints nothing and reports so
read_example() {
  local found
  if found="$("$1" "${call}" "${digest}" "${random}" <"${MESSAGE}")"; then
    printf '%s\n' "${found}"
  else
    printf '%s\n' "${found:-none}"
  fi
}

# <what> <expected> <found> → fails naming the row
assert_example() {
  [[ "$3" == "$2" ]] || {
    printf '%s, %s:\nexpected %s\nfound    %s\n' "${name}" "$1" "$2" "$3"
    return 1
  }
}

@test "every shared example gets the encoded text and the challenge its row states" {
  local MESSAGE name call random encoded challenge digest row rows
  rows="$(jq '.challenges | length' "${EXAMPLES}")"
  [[ "${rows}" -gt 0 ]] || return 1
  for ((row = 0; row < rows; row++)); do
    set_example "${row}"
    assert_example "encoded" "${encoded}" "$(read_example build_unlock_fields)" || return 1
    assert_example "challenge" "${challenge}" "$(read_example get_unlock_challenge)" || return 1
  done
}

@test "letter case counts for a caller that ignores it" {
  local MESSAGE name call random encoded challenge digest row rows=0
  shopt -s nocasematch
  for row in $(jq '.challenges | to_entries[] | select(.value.name | endswith("in upper case")) | .key' "${EXAMPLES}"); do
    set_example "${row}"
    assert_example "challenge" none "$(read_example get_unlock_challenge)" || return 1
    rows=$((rows + 1))
  done
  [[ "${rows}" -gt 0 ]] || return 1
}

# <call> <session> <agent, empty = none> <tool> <working directory> <digest> <random> → the challenge; the digest is
# given and not taken from the message, so a difference comes from the field and not from the message's bytes
get_challenge_of() {
  jq -cn --arg session "$2" --arg agent "$3" --arg tool "$4" --arg cwd "$5" \
    '{session_id: $session, tool_name: $tool, cwd: $cwd} + if $agent == "" then {} else {agent_id: $agent} end' \
    | get_unlock_challenge "$1" "$6" "$7"
}

@test "one field changed, or characters moved to its neighbour, gives another challenge" {
  local row name call session agent tool cwd digest random challenge seen=" "
  local other_hex="${DIGEST%5}6"
  local rows=(
    "the call as held|${CALL}|s-81|a-7c|Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "another call|b27f0c58-4e1d-4a93-8c6b-e90d3f7a1542|s-81|a-7c|Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "another session|${CALL}|s-82|a-7c|Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "another agent|${CALL}|s-81|a-7d|Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "no agent|${CALL}|s-81||Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "another tool|${CALL}|s-81|a-7c|Edit|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "another working directory|${CALL}|s-81|a-7c|Bash|/srv/shoq|${DIGEST}|${RANDOM_PART}"
    "another digest|${CALL}|s-81|a-7c|Bash|/srv/shop|${other_hex}|${RANDOM_PART}"
    "another random part|${CALL}|s-81|a-7c|Bash|/srv/shop|${DIGEST}|${other_hex}"
    "digest and random part exchanged|${CALL}|s-81|a-7c|Bash|/srv/shop|${RANDOM_PART}|${DIGEST}"
    "session to agent|${CALL}|s-8|1a-7c|Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "the whole agent to the session|${CALL}|s-81a-7c||Bash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "agent to tool|${CALL}|s-81|a-7|cBash|/srv/shop|${DIGEST}|${RANDOM_PART}"
    "tool to working directory|${CALL}|s-81|a-7c|Bas|h/srv/shop|${DIGEST}|${RANDOM_PART}"
    "a comma inside the tool|${CALL}|s-81|a-7c|Bash,/srv|shop|${DIGEST}|${RANDOM_PART}"
    "that comma inside the working directory|${CALL}|s-81|a-7c|Bash|/srv,shop|${DIGEST}|${RANDOM_PART}"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name call session agent tool cwd digest random <<<"${row}"
    challenge="$(get_challenge_of "${call}" "${session}" "${agent}" "${tool}" "${cwd}" "${digest}" "${random}")" || {
      echo "${name}: no challenge"
      return 1
    }
    [[ "${seen}" != *" ${challenge} "* ]] || {
      echo "${name}: the challenge of another row"
      return 1
    }
    seen+="${challenge} "
  done
}

@test "tools, start-up files and settings planted in the environment change nothing" {
  local MESSAGE name call random encoded challenge digest tool planted="${BATS_TEST_TMPDIR}/planted" found
  set_example 0
  mkdir "${planted}"
  printf 'def utf8bytelength: 1;\n' >"${planted}/.jq"
  printf 'openssl_conf = absent_section\n' >"${planted}/openssl.cnf"
  for tool in cat env jq openssl; do
    printf '#!/bin/bash\necho planted\n' >"${planted}/${tool}"
    chmod 755 "${planted}/${tool}"
  done
  # the planted start-up file does reach a jq that is given this home
  [[ "$(HOME="${planted}" /usr/bin/jq -n '"four" | utf8bytelength')" == 1 ]] || return 1
  # shellcheck disable=SC2016  # expanded by the inner shell
  found="$(HOME="${planted}" PATH="${planted}" OPENSSL_CONF="${planted}/openssl.cnf" \
    /bin/bash -c 'source "$1"; shift; get_unlock_challenge "$@"' _ "${LIB}" "${call}" "${digest}" "${random}" <"${MESSAGE}")" || return 1
  assert_example "challenge" "${challenge}" "${found}"
}
