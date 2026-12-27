#!/bin/bash -p
# host-check-version.sh — run by the check's hook while a call waits: notes in the run's folder under which version of the
# host the call was made. Takes the host's message about the call on stdin; decides nothing about the call.
#
# The version is the one in the entry of that very call in the session's record, and the entry has to be younger than the
# host's process: a session resumed after an update still holds entries of the older version.
# shellcheck disable=SC2310  # a failing question is an answer: the version stays unread
set -Eeuo pipefail
IFS=$'\n\t'
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# shellcheck source-path=SCRIPTDIR source=host-check-lib.sh
source "${BASH_SOURCE[0]%/*}/host-check-lib.sh"
SECONDS=0

# get_session_start — when the host's process began, in UTC as ps words it. It is the nearest process above this one that
# stands in the run's list, as the session program entered itself there before it became the host.
get_session_start() {
  local host
  host="$({ cat -- "${CHECK_RUN}/roots" && get_table; } | LC_ALL=C awk -v self="$$" '
    NF == 3 { listed[$0]; next }
    { parent[$1] = $2; line[$1] = $1 " " $3 " " $5 }
    END { for (up = parent[self]; up + 0 > 1; up = parent[up]) if (line[up] in listed) { print up; exit 0 } exit 1 }')" || return 1
  LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p "${host}"
}

# get_call_version <record> <call> <start of the host> — status 1 without an entry of the call from a later second than the
# start, or when two such entries differ. The host writes the record meanwhile, so a line cut short is passed over.
get_call_version() {
  local found
  [[ -f "$1" ]] || return 1
  # shellcheck disable=SC2016  # jq's own variables
  found="$(/usr/bin/jq -nRr --arg session "${CARD_SESSION}" --arg call "$2" --arg start "$3" '
    ($start | strptime("%a %b %d %H:%M:%S %Y") | mktime) as $start
    | [inputs | try (fromjson | select(.type == "assistant" and .sessionId == $session
        and any(.message.content[]; .type == "tool_use" and .id == $call)
        and (.timestamp | sub("[.][0-9]+Z$"; "Z") | fromdateiso8601) > $start)) catch empty | .version]
    | unique | .[]' "$1")" || return 1
  [[ "${found}" =~ ${CHECK_VERSION_FORM} ]] && printf '%s\n' "${found}"
}

# before anything can fail, so that a call whose version stays unread is seen as one
printf 'call\n' >>"${CHECK_VERSIONS}"
set_card
fields="$(/usr/bin/jq -r '.session_id, .tool_use_id, .transcript_path')"
{ IFS= read -r session && IFS= read -r call && IFS= read -r record; } <<<"${fields}"
[[ "${session}" == "${CARD_SESSION}" ]] || exit 1
start="$(get_session_start)"
until version="$(get_call_version "${record}" "${call}" "${start}")"; do
  ((SECONDS < CHECK_ENTRY_S)) || exit 1
  sleep 0.3
done
printf '%s\n' "${version}" >>"${CHECK_VERSIONS}"
