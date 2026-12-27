#!/usr/bin/env bash
# permission-unlock.sh — the hook side's challenge for one held call: what the owner's unlock has to sign. It builds
# only, and never decides a permission.
#
# The rule, followed alike by every builder (examples: monitor/test/fixtures/unlock-challenges.json).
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
# No challenge: a value that is missing (agent_id apart), empty or no string, or a call, digest or random in another form.
#
# System programs by absolute path with an empty environment. Bash 3.2+ (macOS stock).

# An inherited _PERMISSION_UNLOCK_LOADED is not this shell's mark: it is not readonly, so the unset removes it.
unset -v _PERMISSION_UNLOCK_LOADED 2>/dev/null || true
# shellcheck disable=SC2317  # source-context-unaware false positive on this double-source guard
if [[ -n "${_PERMISSION_UNLOCK_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _PERMISSION_UNLOCK_LOADED=1

readonly UNLOCK_CALL_ID='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
readonly UNLOCK_HEX='^[0-9a-f]{64}$'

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

# get_unlock_challenge <call id> <digest> <random> — the challenge for the message on standard input, spelled as a
# browser states it: base64url without padding. Status 1, and nothing printed, when there is none.
# A name the message gives twice counts with its last value here: whether such a call may be allowed is the caller's to judge.
get_unlock_challenge() (
  set -o pipefail
  openssl=(/usr/bin/env -i /usr/bin/openssl)
  # shellcheck disable=SC2310,SC2312  # pipefail carries every status to the or-list
  challenge="$(build_unlock_fields "$@" | "${openssl[@]}" dgst -sha256 -binary 2>/dev/null | "${openssl[@]}" base64 -A 2>/dev/null)" || exit 1
  challenge="${challenge//+/-}"
  challenge="${challenge//\//_}"
  printf '%s\n' "${challenge%=}"
)

# build_unlock_fields <call id> <digest> <random> — the text the challenge is taken over, in the same way
build_unlock_fields() (
  shopt -u nocasematch
  LC_ALL=C
  [[ "$1" =~ ${UNLOCK_CALL_ID} && "$2" =~ ${UNLOCK_HEX} && "$3" =~ ${UNLOCK_HEX} ]] || exit 1
  # HOME: a folder without a jq start-up file; unset, jq asks the account database for the real one
  { printf '["%s","%s","%s"]\n' "$1" "$2" "$3" && /bin/cat; } \
    | /usr/bin/env -i HOME=/var/empty /usr/bin/jq -sej "${UNLOCK_FIELDS_JQ}" 2>/dev/null || exit 1
)
