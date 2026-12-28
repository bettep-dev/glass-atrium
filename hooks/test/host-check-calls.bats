#!/usr/bin/env bats
# host-check-calls.bats — what the hooks of the check's session do with a call: they refuse every one, read the host's version from
# the waiting call's own entry, and may answer only while the run card is good.
# shellcheck disable=SC2154  # lib/host-check.bash sets the places of the scratch home

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/host-check.bash
source "${BATS_TEST_DIRNAME}/lib/host-check.bash"

@test "every call of the session is refused before any dialog, a harmless one included, also when the hook fails" {
  local row change kept
  while IFS='|' read -r row kept change; do
    set_home "${row// /-}"
    (cd "${CODE}" && eval "${change}")
    {
      printf '%s\n' '{"tool_name":"Bash","tool_input":{"command":"ls -a"}}' '{"tool_name":"Bash","tool_input":{"command":"/usr/bin/touch plain.txt"}}' \
        '{"tool_name":"Edit","tool_input":{"file_path":"note.txt","old_string":"red","new_string":"green"}}' \
        '{"tool_name":"Read","tool_input":{"file_path":"note.txt"}}' '{"tool_name":"Glob","tool_input":{"pattern":"*"},"is_input_open":true}'
      # longer than a pipe holds
      jq -nc '{tool_name: "Write", tool_input: {file_path: "note.txt", content: ("red\n" * 25000)}}'
    } | grep -E "\"tool_name\":\"(${kept})\"" >"${ACCOUNT_HOME}/calls"
    start_check calls
    wait_for_check || { echo "${row}"; return 1; }
    [ -s "${ACCOUNT_HOME}/calls" ] && [ "$(cat "${ACCOUNT_HOME}/fates")" = "$(jq -r '.tool_name + " refused"' "${ACCOUNT_HOME}/calls")" ] || {
      echo "${row}: $(<"${ACCOUNT_HOME}/out")"
      cat "${ACCOUNT_HOME}/fates"
      return 1
    }
  done <<'ROWS'
as installed|.*|:
the hook refuses the sample call of the start alone|.*|printf 'IFS= read -r -d "" -t 5 message\n[[ "${message}" != *:\\"true\\"* ]] || exit 2\nexit 1\n' >host-check-gate.sh
the version cannot be read|Bash|echo 'exit 1' >host-check-version.sh
the reading of the version hangs after an input left open|Glob|echo 'exec sleep 60' >host-check-version.sh
ROWS
}

@test "the settings of the session prepare no permission and name no hook but the check's own" {
  jq -e '(keys - ["disableAutoMode", "hooks"] == []) and
    ([.hooks[][].hooks[].command] | length > 0 and all(startswith("/bin/bash -p ~/.glass-atrium/hooks/lib/host-check-")))' "${CODE}/host-check-settings.json"
}

@test "the version of a session is what the entries of its waiting calls name, all written since its process began, and one for all" {
  local row entries asked change want got
  perl -pi -e 's{^(readonly CHECK_ENTRY_S=).*}{${1}2}' "${CODE}/host-check-lib.sh"
  mkdir -p "${RUN}"
  # stands for the starter and the host: writes the card, enters itself in the run's list, keeps the session's record and
  # asks about each call. An entry is "<kind> <session> <call> <seconds from now> <version>", a call "<session> <call>".
  cat >"${ACCOUNT_HOME}/session" <<'EOF'
umask 077
export TZ=Asia/Seoul
source "$1/host-check-lib.sh"
rm "${CHECK_RUN}"/{card,roots,versions,record} 2>/dev/null
cd "${CHECK_RUN}"
add_process "$$"
own=0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 foreign=5b0f6d0e-6f0a-4a52-9f3c-2f1f6f1f7c11
put_card 1 "${own}" "$(get_steady_s) $(get_boot)" 0
put_entries() {
  jq -rn --arg entries "$1" --arg own "${own}" --arg foreign "${foreign}" '$entries | split(", ")[] | split(" ") as [$kind, $session, $call, $after, $version]
    | {type: $kind, sessionId: {$own, $foreign}[$session], timestamp: (now + ($after | tonumber) | strftime("%Y-%m-%dT%H:%M:%S.512Z")), $version,
       message: {content: [{type: "tool_use", id: $call}]}} | tojson' >>record
}
put_entries "$2"
eval "$4"
while read -r session call; do
  jq -nc --arg session "${!session}" --arg record "${CHECK_RUN}/record" --arg call "${call}" '{session_id: $session, transcript_path: $record, tool_use_id: $call}' \
    | /bin/bash -p "$1/host-check-version.sh" || true
done <<<"${3//, /$'\n'}"
get_session_version || echo none
exit 0
EOF
  while IFS='|' read -r row entries asked change want; do
    got="$(/bin/bash -p "${ACCOUNT_HOME}/session" "${CODE}" "${entries}" "${asked}" "${change}" 2>&1)" || true
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
neither the first nor the last entry|assistant own a -60 2.1.300, assistant own b 2 2.1.355, assistant own c 3 2.1.356|own b||2.1.355
resumed from an older version, no new entry yet|assistant own a -60 2.1.300|own b||none
an old entry holds the same call|assistant own a -60 2.1.300|own a||none
an old and a new entry hold the same call|assistant own a -60 2.1.300, assistant own a 2 2.1.355|own a||2.1.355
two new entries of one call differ|assistant own a 2 2.1.355, assistant own a 3 2.1.356|own a||none
the entry belongs to another session|assistant foreign a 2 2.1.355|own a||none
the call belongs to another session|assistant own a 2 2.1.355|foreign a||none
another kind of line holds the call|api-request-blob own a 2 2.1.356, assistant own a 2 2.1.355|own a||2.1.355
the entry names no version|assistant own a 2|own a||none
the entry names more than a version|assistant own a 2 2.1.355-beta|own a||none
the entry is only half written|assistant own a 2 2.1.355|own a|perl -0pi -e 's/.{9}\n$//' record|none
half a line stands before the entry||own a|printf '{"type":\n' >record; put_entries "assistant own a 2 2.1.355"|2.1.355
the entry comes late||own a|(sleep 1; put_entries "assistant own a 2 2.1.355") &|2.1.355
no record|assistant own a 2 2.1.355|own a|rm record|none
the session is not of the run|assistant own a 2 2.1.355|own a|: >roots|none
no good card|assistant own a 2 2.1.355|own a|rm card|none
two calls under one version|assistant own a 2 2.1.355, assistant own b 3 2.1.355|own a, own b||2.1.355
two calls under two versions|assistant own a 2 2.1.355, assistant own b 3 2.1.356|own a, own b||none
the first of two calls has no entry|assistant own b 3 2.1.355|own a, own b||none
the last of two calls has no entry|assistant own a 2 2.1.355|own a, own b||none
ROWS
}

@test "in a session the version is read while each call waits, and without a call there is none" {
  local row calls want got
  while IFS='|' read -r row calls want; do
    set_home "${row// /-}"
    [ -z "${calls}" ] || jq -nc "${calls} | {tool_name: \"Bash\", tool_input: {command: \"ls\"}}" >"${ACCOUNT_HOME}/calls"
    touch "${ACCOUNT_HOME}/calls"
    start_check works
    wait_for 30 test -e "${ACCOUNT_HOME}/judged" || { echo "${row}"; cat "${ACCOUNT_HOME}/out"; return 1; }
    got="$(ask_library get_session_version)" || got=none
    kill -TERM "${starter}"
    wait_for_check || { echo "${row}"; return 1; }
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
two calls|1, 2|2.1.355
no call||none
ROWS
}

@test "in a session a hook may answer, until the starter is gone or asks for the end" {
  local row act want
  while IFS='|' read -r row act; do
    set_home "${row// /-}"
    start_check asks
    wait_for 20 grep -qs . "${ACCOUNT_HOME}/answers" || { echo "${row}: nothing was asked"; cat "${ACCOUNT_HOME}/out"; return 1; }
    want="run=1"$'\n'"session=$(jq -r '.args[1]' "${ACCOUNT_HOME}/started")"$'\n'
    [[ "$(<"${RUN}/card")" == "${want}start="[0-9]*" "*$'\n'index=0 ]] || { echo "${row}: the card is $(<"${RUN}/card")"; return 1; }
    kill -s "${act}" "${starter}"
    wait_for_check || { echo "${row}"; return 1; }
    wait_for 20 is_run_gone && wait_for 12 is_nothing_living || { echo "${row}: something stays"; return 1; }
    [ "$(uniq "${ACCOUNT_HOME}/answers")" = $'open\nvoid' ] || { echo "${row}: $(uniq "${ACCOUNT_HOME}/answers")"; return 1; }
  done <<'ROWS'
the starter is killed|KILL
the starter asks for the end|TERM
ROWS
}

@test "a hook may answer only while the check is switched on and its card is as written, from this start of the computer and within the time" {
  local row age boot change want got
  mkdir -p "${RUN}"
  # stands for the starter: writes the card and is the parent of the one that asks
  cat >"${ACCOUNT_HOME}/writer" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
rm "\${CHECK_RUN}"/{card,roots,other,asked} 2>/dev/null
add_process "\$\$"
boot="\$(get_boot)"
put_card 4 0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 "\$((\$(get_steady_s) - \$1)) \${2:-\${boot}}" 2
cd "\${CHECK_RUN}"
eval "\$3"
/bin/bash -p "${ACCOUNT_HOME}/ask"
exit 0
EOF
  while IFS='|' read -r row age boot change want; do
    set_switch
    got="$(/bin/bash -p "${ACCOUNT_HOME}/writer" "${age}" "${boot}" "${change}" 2>&1)" || true
    [ "${got}" = "${want}" ] || { echo "${row}: ${got}"; return 1; }
  done <<'ROWS'
as written|0|||open
shortly before the limit|60|||open
at the limit|90|||void
the end is asked for|0||: >asked|void
the check is switched off|0||rm "${CHECK_FOLDER}-switch"|void
a file of the check changed|0||echo >>"${CHECK_CODE}/host-check-gate.sh"|void
past the limit with a later end in it|90||echo end=999999999 >>card|void
a start that is still to come|-60|||void
from before a restart|0|6F9619FF-8B86-D011-B42D-00C04FC964FF||void
with a call in it|0||echo 'call=touch plain.txt' >>card|void
without its index|0||perl -ni -e 'print unless /^index/' card|void
a link to a good one|0||mv card other; ln -s other card|void
open to others|0||chmod 644 card|void
no card|0||rm card|void
ROWS
}

is_ready_for_go() { [ "$(wc -l <"${ACCOUNT_HOME}/ready")" -eq 8 ]; }

@test "of all that move the card on from the same call one alone wins, and a winner that dies leaves it to nobody" {
  local round index
  mkdir -p "${RUN}"
  ask_library 'put_card 1 0f54c2aa-9d1e-4b6f-8a37-5c1de2b09f43 "5 $(get_boot)" 0'
  cat >"${ACCOUNT_HOME}/mover" <<EOF
umask 077
source "${CODE}/host-check-lib.sh"
set_card || exit 1
echo ready >>"${ACCOUNT_HOME}/ready"
until [ -e "${ACCOUNT_HOME}/go" ]; do sleep 0.1; done
if update_card_index; then echo "won \${CARD_INDEX}" >>"${ACCOUNT_HOME}/won"; fi
EOF
  for round in 1 2 3; do
    # the third round: a winner has made its claim and died before it moved the card on
    [ "${round}" -lt 3 ] || mkdir "${RUN}/step-2"
    : >"${ACCOUNT_HOME}/ready"
    for _ in 1 2 3 4 5 6 7 8; do /bin/bash -p "${ACCOUNT_HOME}/mover" 3>&- & done
    wait_for 20 is_ready_for_go || { echo "round ${round}: not all are ready"; return 1; }
    : >"${ACCOUNT_HOME}/go"
    wait
    rm "${ACCOUNT_HOME}/go"
    index="$(sed -n 's/^index=//p' "${RUN}/card")"
    [ "${index}" = "$((round < 3 ? round : 2))" ] || { echo "round ${round}: the card stands at ${index}"; return 1; }
  done
  [ "$(<"${ACCOUNT_HOME}/won")" = $'won 1\nwon 2' ] || { echo "winners: $(<"${ACCOUNT_HOME}/won")"; return 1; }
}
