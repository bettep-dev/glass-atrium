#!/usr/bin/env bash
# permission-unlock.sh — the hook side's check of the owner's unlock for one held call: it builds the challenge that the
# unlock has to sign, and says whether a browser's answer is valid. It never decides a permission.
#
# The rule of the challenge, followed alike by every builder (examples: monitor/test/fixtures/unlock-challenges.json).
# Challenge: SHA-256 over these nine fields in this order, with no byte before, between or after them.
#   tag      glass-atrium/permission-unlock/1, purpose and version
#   answer   allow
#   call     the held call's id, a UUID in lower case
#   session  session_id of the message
#   agent    agent_id of the message; empty when the message has none
#   tool     tool_name of the message
#   folder   cwd of the message
#   digest   of the message, over every byte the host wrote (monitor/src/server/queue/held-calls.ts → Digest rule)
#   random   the hook's own for one opening: 32 bytes as 64 lowercase hex digits
# field: <length>:<text>, with the text in UTF-8 and its length in bytes, decimal, no leading zero → no character can
# pass from one field to its neighbour and leave the sum the same.
# message: exactly one JSON object; its four values as a JSON parser reads them, letter case, spaces and composition kept.
# No challenge: a value that is missing (agent_id apart), empty or no string, or a call, digest or random in another form;
# nor for a message with an escaped high surrogate (\ud800 to \udbff) that no low one follows at once, wherever it stands:
# the system's jq refuses it whole, while a browser or Node reads it. Nor, for the same reason, for a message that opens a
# list or an object where those open around it count 256 or more, a list as one and an object as two (measured on jq 1.7.1).
#
# System programs by absolute path with an empty environment. Values pass through pipes alone: a temporary file, a
# here-string's included, could be exchanged by any program of the account. Bash 3.2+ (macOS stock).
# Each function can be called by itself: it runs in a subshell of its own, which starts with reset_unlock_shell.

# An inherited _PERMISSION_UNLOCK_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _PERMISSION_UNLOCK_LOADED 2>/dev/null || true
# shellcheck disable=SC2317  # source-context-unaware false positive on this double-source guard
if [[ -n "${_PERMISSION_UNLOCK_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _PERMISSION_UNLOCK_LOADED=1

readonly UNLOCK_CALL_ID='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
readonly UNLOCK_HEX='^[0-9a-f]{64}$'
# an approval page's address: a name new at each opening, 16 random bytes in lowercase hex, below the site the keys belong to
readonly UNLOCK_ADDRESS='^http://[0-9a-f]{32}\.(queue-answer\.localhost):[1-9][0-9]{0,4}$'
readonly UNLOCK_ANSWER='^([A-Za-z0-9_-]+) ([A-Za-z0-9_-]+) ([A-Za-z0-9_-]+) ([A-Za-z0-9_-]+)$'
# the authenticator's marks "user present" and "user verified"
readonly UNLOCK_MARKS=5

# [call, digest, random], then the message → the nine fields. Each error has a text: some jq versions take one without
# as no result and end with status 0.
# shellcheck disable=SC2016  # jq's own variables
readonly UNLOCK_FIELDS_JQ='
def text: if type == "string" and . != "" then . else error("no text") end;
if length == 2 then . else error("not one message") end
| .[0] as [$call, $digest, $random]
| .[1]
| [
    "glass-atrium/permission-unlock/1", "allow", $call,
    (.session_id | text), (if has("agent_id") then .agent_id | text else "" end), (.tool_name | text), (.cwd | text),
    $digest, $random
  ]
| map("\(utf8bytelength):\(.),")
| add'

# the browser's statement → what it says of kind, challenge, page, a frame of another site, a site around it
readonly UNLOCK_STATEMENT_JQ='
if length == 1 then .[0] else error("not one statement") end
| [.type, .challenge, .origin, (if has("crossOrigin") then .crossOrigin else false end), has("topOrigin")]'

# reset_unlock_shell — frees a function's own subshell from what the caller set
reset_unlock_shell() {
  # a hook's own ERR or RETURN trap may end in exit 0, and inherited it would turn a refusal into "valid"
  trap - ERR RETURN
  # +a, +x: a caller's allexport or xtrace would hand the held call to every program's environment, or to standard error
  # +k: a caller's keyword option would take HOME out of the words behind env -i, and jq would start without it
  set +akx -o pipefail
  shopt -u nocasematch
  LC_ALL=C
}

# is_unlock_valid <call id> <digest> <random> <address> <keys> <answer> — whether the browser's answer is the owner's
# unlock for exactly the held call whose message is on standard input: status 0, any other when not. Prints nothing.
#   digest   compared with the message, as the tool input enters the challenge through it alone
#   address  of the approval page the hook made for this opening
#   keys     ANSWER_SETTINGS_KEYS of permission-answer.sh; one that is still pending counts for nothing
#   answer   "<key id> <authenticator data> <statement> <signature>" as the browser gave them, each base64url without padding
# The caller's to hold:
#   - for every function of this file: a shell that ran no start-up file and took no exported function and no option
#     (SHELLOPTS) from its environment (bash -p). The first two can stand in for exit or shopt here; the option keyword
#     leaves this file's patterns and marks to the environment. A sourced library cannot undo that
#   - for every function of this file: no DEBUG trap that functions inherit (functrace) and that ends in exit 0. It runs
#     before reset_unlock_shell and turns a refusal into "valid"
#   - for every function of this file: where it is called in a subshell of the caller's (a pipe, parentheses, a command
#     substitution), no ERR or RETURN trap there that ends in exit 0. It runs once the function has returned and turns a
#     refusal into "valid"
#   - one try per challenge, dropped before this check (a signature has a second valid form), and its age
#   - no allow for a message that gives a name twice: here the last value counts
is_unlock_valid() (
  reset_unlock_shell
  [[ "$4" =~ ${UNLOCK_ADDRESS} ]] || exit 1
  site="${BASH_REMATCH[1]}"
  [[ "$6" =~ ${UNLOCK_ANSWER} ]] || exit 1
  id="${BASH_REMATCH[1]}" authenticator_data="${BASH_REMATCH[2]}" statement="${BASH_REMATCH[3]}" signature="${BASH_REMATCH[4]}"
  # +x: a variable of this name in the environment passes its export mark on, and every program would be given the held call
  local +x message
  # the dot keeps line breaks at the end of the message, which a command substitution drops
  { message="$(/usr/bin/env -i /bin/cat && echo .)"; } 2>/dev/null || exit 1
  message="${message%.}"
  found="$(printf '%s' "${message}" | /usr/bin/env -i /usr/bin/openssl dgst -sha256 2>/dev/null)" || exit 1
  [[ "${found##* }" == "$2" ]] || exit 1
  challenge="$(printf '%s' "${message}" | get_unlock_challenge "$1" "$2" "$3")" || exit 1
  public_key="$(get_unlock_key "${id}" "$5")" || exit 1
  is_unlock_statement "${statement}" "${challenge}" "$4" \
    && is_unlock_authenticator_data "${authenticator_data}" "${site}" \
    && is_unlock_signature "${signature}" "${public_key}" "${authenticator_data}" "${statement}"
)

# get_unlock_key <key id> <keys> — the active key of that id; status 1 when there is none
get_unlock_key() (
  reset_unlock_shell
  mark=$'\n'"active $1 "
  keys=$'\n'"$2"
  [[ "${keys}" == *"${mark}"* ]] || exit 1
  key="${keys#*"${mark}"}"
  printf '%s\n' "${key%%$'\n'*}"
)

# is_unlock_statement <statement> <challenge> <address> — signed as an unlock, for this challenge, on the page at this
# address, which stands in no frame
is_unlock_statement() (
  reset_unlock_shell
  found="$(get_unlock_bytes "$1" | /usr/bin/env -i HOME=/var/empty /usr/bin/jq -sce "${UNLOCK_STATEMENT_JQ}" 2>/dev/null)" || exit 1
  [[ "${found}" == "[\"webauthn.get\",\"$2\",\"$3\",false,false]" ]]
)

# is_unlock_authenticator_data <authenticator data> <site> — made for this site, the owner present and verified
is_unlock_authenticator_data() (
  reset_unlock_shell
  hex="$(get_unlock_bytes "$1" | /usr/bin/env -i /usr/bin/od -An -v -tx1 2>/dev/null)" || exit 1
  hex="${hex//[[:space:]]/}"
  site_digest="$(printf '%s' "$2" | /usr/bin/env -i /usr/bin/openssl dgst -sha256 2>/dev/null)" || exit 1
  # 32 bytes of the site's digest, 1 of marks, 4 of a counter; more only with an extension, which the approval page never asks for
  [[ "${#hex}" -eq 74 && "${hex:0:64}" == "${site_digest##* }" ]] || exit 1
  (((16#${hex:64:2} & UNLOCK_MARKS) == UNLOCK_MARKS))
)

# is_unlock_signature <signature> <public key> <authenticator data> <statement> — this key's over the two, by openssl,
# which takes no key whose point is not on the curve. Plain pipes on descriptors 3 and 4: in POSIX mode bash 3.2 has no
# process substitution.
is_unlock_signature() (
  reset_unlock_shell
  openssl=(/usr/bin/env -i /usr/bin/openssl)
  found="$({
    printf '%s\n' "-----BEGIN PUBLIC KEY-----" "${2:0:64}" "${2:64}" "-----END PUBLIC KEY-----" | {
      get_unlock_bytes "$1" | {
        { get_unlock_bytes "$3" && get_unlock_bytes "$4" | "${openssl[@]}" dgst -sha256 -binary; } \
          | "${openssl[@]}" dgst -sha256 -verify /dev/fd/3 -signature /dev/fd/4
      } 4<&0
    } 3<&0
  } 2>/dev/null)" || exit 1
  [[ "${found}" == "Verified OK" ]]
)

# get_unlock_bytes <base64url without padding> — the bytes it spells
get_unlock_bytes() (
  reset_unlock_shell
  text="${1//-/+}"
  text="${text//_//}"
  while ((${#text} % 4)); do text+="="; done
  printf '%s' "${text}" | /usr/bin/env -i /usr/bin/openssl base64 -d -A 2>/dev/null
)

# get_unlock_challenge <call id> <digest> <random> — the challenge for the message on standard input, spelled as a
# browser states it: base64url without padding. Status 1, and nothing printed, when there is none.
# The digest is taken as given and not compared with the message.
get_unlock_challenge() (
  reset_unlock_shell
  openssl=(/usr/bin/env -i /usr/bin/openssl)
  challenge="$(build_unlock_fields "$@" | "${openssl[@]}" dgst -sha256 -binary 2>/dev/null | "${openssl[@]}" base64 -A 2>/dev/null)" || exit 1
  challenge="${challenge//+/-}"
  challenge="${challenge//\//_}"
  printf '%s\n' "${challenge%=}"
)

# build_unlock_fields <call id> <digest> <random> — the text the challenge is taken over, in the same way
build_unlock_fields() (
  reset_unlock_shell
  [[ "$1" =~ ${UNLOCK_CALL_ID} && "$2" =~ ${UNLOCK_HEX} && "$3" =~ ${UNLOCK_HEX} ]] || exit 1
  # HOME: a folder without a jq start-up file. Without it the jq of macOS (1.7.1) knows no home at all; other versions unmeasured
  { printf '["%s","%s","%s"]\n' "$1" "$2" "$3" && /usr/bin/env -i /bin/cat; } \
    | /usr/bin/env -i HOME=/var/empty /usr/bin/jq -sej "${UNLOCK_FIELDS_JQ}" 2>/dev/null || exit 1
)
