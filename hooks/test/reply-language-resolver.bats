#!/usr/bin/env bats
# reply-language-resolver.bats — hooks/lib/reply_language.py, the newest-human-message finder and its `turn`
# subcommand, the current-turn reader.
# Contracts protected:
# - only origin kind `human` is the user's message
# - an entry whitespace-empty after wrapper, paste and code removal is passed over
# - the transcript read stays bounded
# - `turn`: the current turn starts at the newest entry with a turn position, whatever its origin, and owns only the
#   tool calls after it, the newest of them named; its start time is the start entry's; a compaction summary is passed
#   over unless the transcript opens on it; no turn start within the cap is no turn
# - an entry whose message is no object is passed over
# - an unknown subcommand exits non-zero
# - an address and a host block are taken out by their exact shapes, and a long message of either kind of text
#   is read in time that grows with its length

# shellcheck disable=SC2154  # BATS_TEST_DIRNAME is set by bats before the file loads
HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
LIB="${HOOKS_DIR}/lib/reply_language.py"
CORPUS="${BATS_TEST_DIRNAME}/corpus/reply-language"
# The whole output contract: any other key, a language or script field included, fails the row.
OUTPUT_KEYS='["bytes_read","entry","prose","reason","status","truncated"]'
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=lib/turn-transcript.bash
source "${BATS_TEST_DIRNAME}/lib/turn-transcript.bash"
# run_with_deadline: stock macOS ships no timeout binary, so the row that must not wait uses the hooks' own.
# shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  RL_TMP="$(mktemp -d -t reply-language.XXXXXX)"
}

teardown() {
  if ga_guard_path "${RL_TMP:-}"; then rm -rf -- "${RL_TMP:?}"; fi
}

# One human entry buried under machine entries — the compaction / task-notification drift shape
# Args: $1=path $2=bytes of assistant noise before the human entry $3=bytes of task notifications after it
build_drift_transcript() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, sys

path, before, after = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])


def dump(entry):
    return json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"


noise = dump({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "x" * 8000}]}})
notice = dump({"type": "user", "origin": {"kind": "task-notification"},
               "message": {"role": "user", "content": "<task-notification>" + "Background result line. " * 40 + "</task-notification>"}})
human = dump({"type": "user", "origin": {"kind": "human"}, "message": {"role": "user", "content": "이 결과 한국어로 정리해줘"}})
with open(path, "w", encoding="utf-8") as fh:
    fh.write(noise * (before // len(noise)))
    fh.write(human)
    fh.write(notice * (after // len(notice) + 1))
PY
}

# Writes one human user entry per text, oldest first.
# Args: $1=path $@=entry texts
write_human_transcript() {
  local path="${1}" text
  shift
  : >"${path}"
  for text in "$@"; do
    jq -cn --arg text "${text}" \
      '{type: "user", origin: {kind: "human"}, message: {role: "user", content: $text}}' >>"${path}"
  done
}

# Prints "status|entry|prose" for the resolver JSON in ${output}, or the keys outside the contract.
get_found() {
  jq -r --argjson contract "${OUTPUT_KEYS}" '
    (keys - $contract) as $extra
    | if $extra != [] then "extra keys: \($extra)" else [.status, .entry, .prose] | map(tostring) | join("|") end' \
    <<<"${output}"
}

# Row shape: transcript name|status|entry|prose. A name written to RL_TMP wins over the corpus.
assert_rows() {
  local row name want_status want_entry want_prose path got
  for row in "$@"; do
    IFS='|' read -r name want_status want_entry want_prose <<<"${row}"
    path="${CORPUS}/${name}.jsonl"
    if [[ -f "${RL_TMP}/${name}.jsonl" ]]; then
      path="${RL_TMP}/${name}.jsonl"
    fi
    run python3 "${LIB}" transcript "${path}"
    [[ "${status}" -eq 0 ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
    got="$(get_found)"
    [[ "${got}" == "${want_status}|${want_entry}|${want_prose}" ]] || {
      echo "${name}: got ${got}"
      return 1
    }
  done
}

@test "only origin-kind human entries are the user's message, whatever machine entries follow them" {
  write_human_transcript "${RL_TMP}/message-no-object.jsonl" 'Now apply the review comments please'
  jq -cn '{type: "user", origin: {kind: "human"}, message: null},
    {type: "user", origin: {kind: "human"}, message: "Run it again"}' >>"${RL_TMP}/message-no-object.jsonl"
  assert_rows \
    'message-no-object|found|user|Now apply the review comments please' \
    'newest-human-korean|found|user|좋아, 이제 리뷰 반영해줘' \
    'newest-human-english|found|user|Now apply the review comments please' \
    'queued-human|found|queued_command|중간에 하나 더: 로그도 같이 확인해줘' \
    'task-notification-user|found|user|워크플로 돌려서 결과 알려줘' \
    'task-notification-queued|found|user|워크플로 돌려서 결과 알려줘' \
    'peer|found|user|레인 상태 확인해줘' \
    'channel|found|user|Summarize the open pull requests' \
    'compact-summary|found|user|이 계획대로 진행해줘' \
    'clear|none|null|null' \
    'sdk-cli|none|null|null' \
    'no-such-transcript|none|null|null'
}

@test "an entry whitespace-empty after wrapper, paste and code removal is passed over, and nothing else is" {
  write_human_transcript "${RL_TMP}/fenced-code-only.jsonl" '이 로그 좀 봐줘' $'```\nError: build failed\n```'
  write_human_transcript "${RL_TMP}/url-only.jsonl" '이 로그 좀 봐줘' 'https://example.com/build/42'
  write_human_transcript "${RL_TMP}/identifiers-only.jsonl" '이 로그 좀 봐줘' 'hooks/lib/reply_language.py?'
  assert_rows \
    'paste-only|found|user|이 로그 좀 봐줘' \
    'command-args|found|user|이 변경 사항 검토해줘' \
    'fenced-code-only|found|user|이 로그 좀 봐줘' \
    'url-only|found|user|이 로그 좀 봐줘' \
    'paste-dominated|found|user|왜 실패했는지 원인 찾아줘' \
    'identifiers-only|found|user|hooks/lib/reply_language.py?'
}

@test "an address is taken out from its scheme to the next white space, and a look-alike stays" {
  # Row shape: text|prose. The scheme starts with a letter at a word start; what is before it stays.
  local -a rows=(
    'see https://example.com/a?b=1 please|see please'
    'see git+ssh://host/repo.git now|see now'
    'see x.y-z://t now|see now'
    'see _a://b now|see _a://b now'
    'see 9a://b now|see 9a://b now'
    'see +a://b now|see + now'
    'see a.9://b now|see now'
    'see a:// b now|see a:// b now'
    'see ://b now|see ://b now'
    'see 한a://b now|see 한a://b now'
    'see a://b://c now|see now'
    'see http://a and ftp://b both|see and both'
  )
  local row text want
  for row in "${rows[@]}"; do
    text="${row%%|*}"
    want="${row#*|}"
    write_human_transcript "${RL_TMP}/address.jsonl" "${text}"
    run python3 "${LIB}" transcript "${RL_TMP}/address.jsonl"
    [[ "${status}" -eq 0 && "$(get_found)" == "found|user|${want}" ]] || {
      echo "[${text}] gave: $(get_found)"
      return 1
    }
  done
}

@test "a host block is taken out from its opening tag to the first closing tag of the same name" {
  local -a rows=(
    'before <pasted_content>pasted</pasted_content> after|before after'
    'before <pasted_content id="1">a > b</pasted_content x> after|before after'
    'before <pasted_content a="x>y">z</pasted_content> after|before after'
    'before <command-name>/x</command-name><command-message>m</command-message> after|before after'
    'before <pasted_content>one</pasted_content> mid <pasted_content>two</pasted_content> after|before mid after'
    'before <pasted_content>never closed, after|before never closed, after'
    'before <pasted_content>a</command-name> after|before a after'
    'before <pasted_contents>kept</pasted_contents> after|before kept after'
    'before <pasted_content>a</pasted_contentX> after|before after'
    'before <command-name>x <pasted_content>y</pasted_content> z|before x z'
  )
  local row text want
  for row in "${rows[@]}"; do
    text="${row%%|*}"
    want="${row#*|}"
    write_human_transcript "${RL_TMP}/block.jsonl" "${text}"
    run python3 "${LIB}" transcript "${RL_TMP}/block.jsonl"
    [[ "${status}" -eq 0 && "$(get_found)" == "found|user|${want}" ]] || {
      echo "[${text}] gave: $(get_found)"
      return 1
    }
  done
}

@test "a 400 KB message of scheme characters or of opening tags is read without a wait" {
  # Each unit gives a pattern a place to retry from at every word start or every opening tag, which
  # takes the square of the message. The prose that follows the run is still found.
  local unit
  for unit in 'a+' 'a.b' '<pasted_content>' '<command-name ' '://'; do
    python3 -I -S - "${RL_TMP}/long.jsonl" "${unit}" <<'PY'
import json, sys
path, unit = sys.argv[1], sys.argv[2]
size = 400000
text = (unit * (size // len(unit) + 1))[:size] + " 그리고 이건 한국어로 답해줘"
with open(path, "w", encoding="utf-8") as fh:
    entry = {"type": "user", "origin": {"kind": "human"}, "message": {"role": "user", "content": text}}
    fh.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n")
PY
    run run_with_deadline 30 env REPLY_LANG_WINDOW_BYTES=2097152 python3 "${LIB}" transcript "${RL_TMP}/long.jsonl"
    [[ "${status}" -ne 124 ]] || {
      echo "[${unit}] still running after 30 s"
      return 1
    }
    [[ "${status}" -eq 0 && "$(jq -r .status <<<"${output}")" == "found" ]] || {
      echo "[${unit}] exit ${status}: ${output:0:200}"
      return 1
    }
  done
}

@test "a human entry beyond the first read block is still found by the later blocks" {
  build_drift_transcript "${RL_TMP}/drift.jsonl" 0 200000
  run env REPLY_LANG_WINDOW_BYTES=4096 REPLY_LANG_MAX_BYTES=1048576 \
    python3 "${LIB}" transcript "${RL_TMP}/drift.jsonl"
  [[ "${status}" -eq 0 ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  local got bytes_read
  got="$(get_found)"
  bytes_read="$(jq -r '.bytes_read' <<<"${output}")"
  [[ "${got}" == 'found|user|이 결과 한국어로 정리해줘' ]] || {
    echo "${output}"
    return 1
  }
  ((bytes_read > 4096))
}

@test "the read never passes the cap, even when that leaves no human entry found" {
  build_drift_transcript "${RL_TMP}/drift.jsonl" 0 200000
  run env REPLY_LANG_WINDOW_BYTES=4096 REPLY_LANG_MAX_BYTES=65536 \
    python3 "${LIB}" transcript "${RL_TMP}/drift.jsonl"
  [[ "${status}" -eq 0 ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  local got bytes_read
  got="$(jq -r '[.status, .truncated] | map(tostring) | join("|")' <<<"${output}")"
  bytes_read="$(jq -r '.bytes_read' <<<"${output}")"
  [[ "${got}" == 'none|true' ]] || {
    echo "${output}"
    return 1
  }
  ((bytes_read <= 65536))
}

@test "a large drifted transcript is found through a partial read within the default cap" {
  build_drift_transcript "${RL_TMP}/large.jsonl" 20000000 2400000
  run python3 "${LIB}" transcript "${RL_TMP}/large.jsonl"
  [[ "${status}" -eq 0 ]] || {
    echo "exit ${status}: ${output}"
    return 1
  }
  local got stats
  got="$(get_found)"
  stats="$(jq -r '[.truncated, (.bytes_read <= 8388608)] | map(tostring) | join("|")' <<<"${output}")"
  [[ "${got}" == 'found|user|이 결과 한국어로 정리해줘' && "${stats}" == 'false|true' ]] || {
    echo "${output}"
    return 1
  }
}

@test "the current turn starts at the newest entry with a turn position, whatever its origin, and owns only the tool calls after it, a compaction summary passed over" {
  local row name tokens want got started
  # Row shape: name|tokens|status|turn|tools|start time (the entry it is read from)|newest tool call (name:command);
  # an empty value prints as null
  for row in \
    'tool turn and its continuation|start:t-1 tool result text feedback tool result|found|t-1|true|start|Bash:make release' \
    'tool-free turn|start:t-1 text|found|t-1|false|start|null' \
    'notification turn after a tool turn|start:t-1 tool result text notify:n-1 text|found|n-1|false|notify|null' \
    'tool call in a notification turn|start:t-1 text notify:n-1 tool result text|found|n-1|true|notify|Bash:make release' \
    'tool call before a mid-turn compaction|start:t-1 tool result compact:c-1 text|found|t-1|true|start|Bash:make release' \
    'tool call after a mid-turn compaction|start:t-1 text compact:c-1 tool result text|found|t-1|true|start|Bash:make release' \
    'tool-free turn compacted mid-turn|start:t-1 text compact:c-1 text|found|t-1|false|start|null' \
    'transcript opening on a compaction|compact:c-1 tool result text|found|c-1|true|compact|Bash:make release' \
    'second compaction in a transcript opening on one|compact:c-1 text compact:c-2 tool result|found|c-1|true|compact|Bash:make release' \
    'assistant messages that are no object|start:t-1 nullmessage stringmessage text|found|t-1|false|start|null' \
    'record tool after a Bash call|start:t-1 tool result text record result|found|t-1|true|start|mcp__atrium-queue__record:null' \
    'Bash call after the record tool|start:t-1 record result clipending result|found|t-1|true|start|Bash:<cli> pending' \
    'tool call of an earlier turn only|start:t-1 record result notify:n-1 text|found|n-1|false|notify|null' \
    'no turn start|tool result text|none|null|false|null|null'; do
    IFS='|' read -r name tokens want <<<"${row}"
    IFS=' ' read -r -a tokens <<<"${tokens}"
    want="${want//<cli>/${TURN_QUEUE_CLI}}"
    case "${want}" in
      *'|start|'*) started="${TURN_STARTED_AT}" ;;
      *'|notify|'*) started="${TURN_NOTIFIED_AT}" ;;
      *'|compact|'*) started="${TURN_COMPACTED_AT}" ;;
      *) started=null ;;
    esac
    want="${want/|start|/|${started}|}"
    want="${want/|notify|/|${started}|}"
    want="${want/|compact|/|${started}|}"
    write_turn_transcript "${RL_TMP}/turn.jsonl" "${tokens[@]}"
    run python3 "${LIB}" turn "${RL_TMP}/turn.jsonl"
    got="$(jq -r '(keys - ["bytes_read","last_tool","reason","started","status","tools","truncated","turn"]) as $extra
      | if $extra != [] then "extra keys: \($extra)" else [.status, .turn, .tools, .started,
          (.last_tool | if . == null then null else "\(.name):\(.command)" end)] | map(tostring) | join("|") end' \
      <<<"${output}" 2>/dev/null)" || got="unparsed: ${output}"
    [[ "${status}" -eq 0 && "${got}" == "${want}" ]] || {
      echo "${name}: exit ${status}, got ${got}, want ${want}"
      return 1
    }
  done
}

@test "a turn start past the read cap or an unreadable transcript is reported as no turn" {
  write_turn_transcript "${RL_TMP}/long.jsonl" start:t-1 tool result bigtext bigtext bigtext bigtext
  write_turn_transcript "${RL_TMP}/compacted.jsonl" start:t-1 tool result bigtext bigtext bigtext bigtext compact:c-1 text
  local row name path want got
  for row in "past the cap|${RL_TMP}/long.jsonl|none|true|null" \
    "past the cap behind a compaction|${RL_TMP}/compacted.jsonl|none|true|null" \
    "unreadable|${RL_TMP}/no-such.jsonl|none|false|unreadable"; do
    IFS='|' read -r name path want <<<"${row}"
    run env REPLY_LANG_WINDOW_BYTES=1024 REPLY_LANG_MAX_BYTES=4096 python3 "${LIB}" turn "${path}"
    got="$(jq -r '[.status, .truncated, .reason] | map(tostring) | join("|")' <<<"${output}" 2>/dev/null)" || got=""
    [[ "${status}" -eq 0 && "${got}" == "${want}" ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
  done
}

# append_deep_line PATH KIND — one line nested 200,000 deep, far past what the JSON parser of any
# supported Python goes into. KIND human: a human entry whose content is the nest; KIND tool: an
# assistant entry whose tool call's input is the nest. Either carries the marker that gets it parsed.
append_deep_line() {
  python3 -I -S -c '
import sys
path, kind, depth = sys.argv[1], sys.argv[2], 200000
nest = "[" * depth + "]" * depth
if kind == "human":
    line = "{\"type\":\"user\",\"origin\":{\"kind\":\"human\"},\"message\":{\"content\":" + nest + "}}"
else:
    line = ("{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_deep\","
            "\"name\":\"Bash\",\"input\":" + nest + "}]}}")
with open(path, "a", encoding="utf-8") as fh:
    fh.write(line + "\n")
' "$1" "$2"
}

@test "a line nested deeper than the parser goes is passed over, and the entries before it are still read" {
  write_human_transcript "${RL_TMP}/deep.jsonl" "the message before the nested line"
  append_deep_line "${RL_TMP}/deep.jsonl" human
  run python3 "${LIB}" transcript "${RL_TMP}/deep.jsonl"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output:0:300}"; return 1; }
  [[ "$(get_found)" == "found|user|the message before the nested line" ]] || { echo "got: $(get_found)"; return 1; }

  write_turn_transcript "${RL_TMP}/deep-turn.jsonl" start:t-1 tool
  append_deep_line "${RL_TMP}/deep-turn.jsonl" tool
  run python3 "${LIB}" turn "${RL_TMP}/deep-turn.jsonl"
  [[ "${status}" -eq 0 ]] || { echo "exit ${status}: ${output:0:300}"; return 1; }
  [[ "$(jq -r '[.status, .turn, .tools, .last_tool.name] | map(tostring) | join("|")' <<<"${output}")" == "found|t-1|true|Bash" ]] || {
    echo "got: ${output:0:300}"
    return 1
  }
}

@test "an unknown subcommand exits non-zero so a caller falls silent" {
  local name
  for name in bogus text reply; do
    run python3 "${LIB}" "${name}"
    [[ "${status}" -eq 2 && "${output}" == *usage:* ]] || {
      echo "${name}: exit ${status}: ${output}"
      return 1
    }
  done
}
