#!/usr/bin/env bats
# cost-tracker-turn-read.bats — the turn read of cost-tracker.sh's parser: a newest-first scan bounded
# by a byte cap (COST_TRACKER_READ_CAP_BYTES, default CAP_BYTES in lib/transcript_tail.py) and split at
# each real user message, one row per turn. A turn whose start lies beyond the cap never gets a row with
# a partial sum; the current turn gets a parse_error note instead.
#
# Method: the parser python is sliced out of the hook and run as the hook starts it, isolated and
# without site (python3 -I -S), behind a preamble that wraps builtins.open and tallies the bytes
# .read() / .readlines() return for the transcript basename. PYTHONPATH and sitecustomize do not
# reach that start, so a parser that needed either would fail here as it would in the hook.

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/cost-tracker.sh"

# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  CT_TMP="$(mktemp -d)"
  SHIM_DIR="${CT_TMP}/pyshim"
  READ_LOG="${CT_TMP}/read_bytes.log"
  mkdir -p "${SHIM_DIR}"
  cat >"${SHIM_DIR}/count_read.py" <<'PY'
import builtins
import os
import sys

_real_open = builtins.open
_log = os.environ.get("READ_BYTES_FILE", "")
_target = os.environ.get("READ_TARGET", "")


def _tally(n):
    with _real_open(_log, "a", encoding="utf-8") as fh:
        fh.write("%d\n" % n)


class _Counting:
    def __init__(self, f):
        self._f = f

    def read(self, *a):
        data = self._f.read(*a)
        _tally(len(data))
        return data

    def readlines(self, *a):
        lines = self._f.readlines(*a)
        _tally(sum(len(line) for line in lines))
        return lines

    def __getattr__(self, name):
        return getattr(self._f, name)

    def __enter__(self):
        self._f.__enter__()
        return self

    def __exit__(self, *a):
        return self._f.__exit__(*a)


def _open(file, *a, **k):
    f = _real_open(file, *a, **k)
    if _log and _target and isinstance(file, str) and file.endswith(_target):
        return _Counting(f)
    return f


builtins.open = _open
# the program runs as `python3 -c` runs it: its own __main__ namespace, argv ["-c"]
with _real_open(sys.argv[1], encoding="utf-8") as _program:
    _source = _program.read()
sys.argv = ["-c"]
exec(compile(_source, "<string>", "exec"), {"__name__": "__main__", "__builtins__": builtins})
PY
}

teardown() {
  if ga_guard_path "${CT_TMP:-}"; then rm -rf -- "${CT_TMP:?}"; fi
}

# Run the sliced parser. $1=transcript $2=read cap bytes (empty → the default cap) $3…=NAME=value
# settings that win over the ones below.
run_parser() {
  local body
  body="$(sed -n "/^PARSED=\$(DATE/,/^' 2>/p" "${HOOK_SH}" | sed -n "/python3 -I -S -c '/,/^' 2>/p" | sed '1d;$d')"
  printf '%s\n' "${body}" >"${CT_TMP}/parser.py"
  : >"${READ_LOG}"
  run env DATE="2026-12-16" TIME="01:00:00" SESSION_ID="sess-turn-read" \
    TRANSCRIPT_PATH="${1}" COST_TRACKER_TODAY="2026-12-16" COST_TRACKER_READ_CAP_BYTES="${2}" \
    PRICING_LIB_DIR="${HOOKS_DIR}/lib" PRICING_REMOTE_DISABLE=1 HOME="${CT_TMP}" GA_DATA_ROOT="${CT_TMP}/.glass-atrium" \
    READ_TARGET="${1##*/}" READ_BYTES_FILE="${READ_LOG}" "${@:3}" \
    python3 -I -S "${SHIM_DIR}/count_read.py" "${CT_TMP}/parser.py"
}

read_bytes() {
  local sum=0 n
  while IFS= read -r n; do
    sum=$((sum + n))
  done <"${READ_LOG}"
  printf '%s\n' "${sum}"
}

# "<dedup_key>:<input>/<output>/<num_turns>" of each turn row in ${output}, in the order sent.
turn_rows() {
  printf '%s\n' "${output}" \
    | jq -rR 'fromjson? | select(.kind == "turn") | "\(.dedup_key):\(.input_tokens)/\(.output_tokens)/\(.num_turns)"' \
    | paste -sd' ' -
}

# Write transcript $1, one record per following spec: user=<uuid> · msg=<id>/<input>/<output> ·
# line=<raw text>; a trailing @<ISO time> or @now stamps the record. MODEL names the priced model.
make_transcript() {
  python3 - "$@" <<'PY'
import datetime
import json
import os
import sys

with open(sys.argv[1], "w", encoding="utf-8") as f:
    for spec in sys.argv[2:]:
        spec, _, stamp = spec.partition("@")
        kind, _, value = spec.partition("=")
        if kind == "line":
            f.write(value + "\n")
            continue
        if kind == "user":
            record = {"type": "user", "uuid": value, "message": {"role": "user", "content": "prompt"}}
        else:
            mid, inp, out = value.split("/")
            record = {"type": "assistant", "message": {
                "role": "assistant", "id": mid, "model": os.environ.get("MODEL", "claude-opus-4-8"),
                "stop_reason": "end_turn", "usage": {"input_tokens": int(inp), "output_tokens": int(out),
                "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}}
        if stamp == "now":
            stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
            stamp = stamp.replace("+00:00", "Z")
        if stamp:
            record["timestamp"] = stamp
        f.write(json.dumps(record) + "\n")
PY
}

# Main-row field from the parser's first stdout line.
main_field() {
  printf '%s\n' "${output}" | head -1 | python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1]))' "${1}"
}

# An older turn, then the current turn: two distinct priced messages, one replayed across a
# tool round-trip, written with CRLF line ends when $2 is "crlf".
make_two_turns() {
  python3 - "$1" "${2:-lf}" <<'PY'
import json
import sys
path, ending = sys.argv[1], "\r\n" if sys.argv[2] == "crlf" else "\n"

def assistant(mid, inp, out):
    return {"type": "assistant", "message": {"role": "assistant", "id": mid, "model": "claude-opus-4-8",
            "stop_reason": "end_turn", "usage": {"input_tokens": inp, "output_tokens": out,
            "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}}

rows = [
    {"type": "user", "uuid": "u-old", "message": {"role": "user", "content": "old prompt"}},
    assistant("m-old", 1000, 1000),
    {"type": "user", "uuid": "u-cur", "message": {"role": "user", "content": "현재 요청"}},
    assistant("m1", 10, 20),
    {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "ok"}]}},
    assistant("m1", 10, 20),
    assistant("m2", 5, 7),
]
with open(path, "w", encoding="utf-8", newline="") as f:
    for row in rows:
        f.write(json.dumps(row, ensure_ascii=False) + ending)
PY
}

# A real user message on the first line, then about $2 MB of 2.7 MB assistant lines.
make_long_turn() {
  python3 - "$1" "$2" <<'PY'
import json
import sys
path, megabytes = sys.argv[1], int(sys.argv[2])
line = json.dumps({"type": "assistant", "message": {"role": "assistant",
                   "content": [{"type": "text", "text": "t" * 2700000}]}}) + "\n"
with open(path, "w", encoding="utf-8") as f:
    f.write(json.dumps({"type": "user", "uuid": "u-start", "message": {"role": "user", "content": "go"}}) + "\n")
    for _ in range(megabytes * 1000000 // len(line)):
        f.write(line)
PY
}

@test "each of two turns before one Stop gets a row that sums its distinct messages" {
  local row
  for row in lf crlf; do
    make_two_turns "${CT_TMP}/turns-${row}.jsonl" "${row}"
    run_parser "${CT_TMP}/turns-${row}.jsonl" ""
    [ "${status}" -eq 0 ] || {
      echo "${row}: ${output}"
      return 1
    }
    [ "$(turn_rows)" = "u-old:1000/1000/1 u-cur:15/27/2" ] || {
      echo "${row}: ${output}"
      return 1
    }
  done
}

@test "the turn rows of one Stop count each message once and leave out what is not a whole turn of this session" {
  # name|transcript creation, epoch seconds|cap ("cut" → the window starts inside the first record)|records|turn rows
  local rows=(
    "message replayed across a boundary|||user=u1 msg=m0/1/2 msg=m1/10/20 user=u2 msg=m1/10/20 msg=m2/5/7|u1:1/2/1 u2:15/27/2"
    "earlier turn without usage|||user=u1 user=u2 msg=m2/5/7|u2:5/7/1"
    "current turn without usage|||user=u1 msg=m1/10/20 user=u2|u1:10/20/1 u2:0/0/0"
    "earlier turn that starts beyond the cap||cut|user=u1 msg=m1/10/20 user=u2 msg=m2/5/7|u2:5/7/1"
    "line that holds no object|||user=u1 msg=m1/10/20 line=[] user=u2 msg=m2/5/7|u1:10/20/1 u2:5/7/1"
    "turn that ended before the transcript was created|1767225600||user=u1 msg=m1/10/20@2025-12-31T23:59:59.900Z user=u2 msg=m2/5/7@2026-01-01T00:00:00.100Z user=u3 msg=m3/3/4|u2:5/7/1 u3:3/4/1"
  )
  local row name born cap records want tx="${CT_TMP}/turns.jsonl"
  local -a specs
  for row in "${rows[@]}"; do
    IFS='|' read -r name born cap records want <<<"${row}"
    read -ra specs <<<"${records}"
    make_transcript "${tx}" "${specs[@]}"
    if [ "${cap}" = "cut" ]; then
      cap=$(($(wc -c <"${tx}") - 10))
    fi
    run_parser "${tx}" "${cap}" TRANSCRIPT_BORN_AT="${born}"
    [ "${status}" -eq 0 ] && [ "$(turn_rows)" = "${want}" ] || {
      echo "${name}: want '${want}', got '$(turn_rows)' from: ${output}"
      return 1
    }
  done
}

@test "usage ahead of the first real user message keeps one key across Stops" {
  local tx="${CT_TMP}/preamble.jsonl" first
  make_transcript "${tx}" msg=m0/1/2
  run_parser "${tx}" "" TIME="01:00:00"
  first="$(turn_rows)"

  make_transcript "${tx}" msg=m0/1/2 user=u1 msg=m1/10/20
  run_parser "${tx}" "" TIME="02:00:00"

  [ -n "${first}" ] && [ "$(turn_rows)" = "${first} u1:10/20/1" ] || {
    echo "first Stop '${first}', second Stop: ${output}"
    return 1
  }
}

@test "an earlier turn is dated and priced at the local day it ended, not at this Stop" {
  local sot="${CT_TMP}/pricing.json" tx="${CT_TMP}/dated.jsonl" row tz want got
  jq '.models["claude-opus-4-8"] = {input: 5, output: 25, cache_read: 0.5, cache_creation: 6.25,
    tiers: [{until: "2026-08-31", input: 2, output: 10, cache_read: 0.2, cache_creation: 2.5}]}' \
    "${HOOKS_DIR}/pricing.json" >"${sot}"
  make_transcript "${tx}" user=u1 msg=m1/1000/500@2026-08-31T20:00:00.250Z user=u2 msg=m2/5/7

  # time zone|date time cost of the earlier turn: the last day of the tier in UTC, the next day in UTC+9
  for row in "UTC0|2026-08-31 20:00:00 0.007" "KST-9|2026-09-01 05:00:00 0.0175"; do
    tz="${row%%|*}" want="${row#*|}"
    run_parser "${tx}" "" TZ="${tz}" PRICING_SOT_PATH="${sot}"
    got="$(printf '%s\n' "${output}" | jq -rR 'fromjson? | select(.dedup_key == "u1") | "\(.date) \(.time) \(.cost_usd)"')"
    [ "${got}" = "${want}" ] || {
      echo "${tz}: want '${want}', got '${got}' from: ${output}"
      return 1
    }
  done
}

@test "an unknown model is named once per Stop, however many turns it priced" {
  local tx="${CT_TMP}/unknown.jsonl"
  MODEL="claude-foobar-9-9" make_transcript "${tx}" user=u1 msg=m1/10/20 user=u2 msg=m2/5/7 user=u3 msg=m3/3/4
  run_parser "${tx}" ""

  [ "$(turn_rows)" = "u1:10/20/1 u2:5/7/1 u3:3/4/1" ] || {
    echo "${output}"
    return 1
  }
  [ "$(printf '%s\n' "${output}" | grep -c 'model=unknown:claude-foobar-9-9')" -eq 1 ] || {
    echo "${output}"
    return 1
  }
}

@test "the hook hands the writer every turn of this session and none from before its transcript was created" {
  local tree="${CT_TMP}/tree/hooks" tx="${CT_TMP}/fork.jsonl" born stdin_json got
  mkdir -p "${tree}"
  cp "${HOOK_SH}" "${HOOKS_DIR}/hook-utils.sh" "${HOOKS_DIR}/pricing.json" "${tree}/"
  ln -s "${HOOKS_DIR}/lib" "${tree}/lib"
  ln -s "${HOOKS_DIR}/../scripts" "${CT_TMP}/tree/scripts"
  # stands in for the database writer: keeps the envelope it is sent
  printf 'import os, sys\nopen(os.environ["SENT_FILE"], "w").write(sys.stdin.read())\n' >"${tree}/_pg_dual_write.py"

  make_transcript "${tx}" user=u1 msg=m1/10/20@2020-01-01T00:00:00.000Z user=u2 msg=m2/5/7@now user=u3 msg=m3/3/4@now
  born="$(stat -c '%W' -- "${tx}" 2>/dev/null || stat -f '%B' -- "${tx}")"
  [ "${born}" != "0" ] && [ "${born}" != "-" ] || skip "this file system reports no creation time"

  stdin_json="$(jq -nc --arg tx "${tx}" '{session_id: "sess-fork", transcript_path: $tx}')"
  # shellcheck disable=SC2016 # $1 and $2 expand in the child shell
  run env HOME="${CT_TMP}" GA_DATA_ROOT="${CT_TMP}/.glass-atrium" CLAUDE_SESSION_ID='' PRICING_REMOTE_DISABLE=1 \
    SENT_FILE="${CT_TMP}/sent.json" \
    bash -c 'printf "%s" "$1" | "$2"' _ "${stdin_json}" "${tree}/cost-tracker.sh"
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  got="$(jq -r '[.rows[] | "\(.dedup_key):\(.input_tokens)"] | join(" ")' "${CT_TMP}/sent.json")"
  [ "${got}" = "u2:5 u3:3" ] || {
    echo "sent '${got}': ${output}"
    return 1
  }
}

@test "bytes read for one Stop do not grow with the transcript beyond the default cap" {
  make_long_turn "${CT_TMP}/long20.jsonl" 20
  make_long_turn "${CT_TMP}/long60.jsonl" 60

  run_parser "${CT_TMP}/long20.jsonl" ""
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  local small_bytes big_bytes
  small_bytes=$(read_bytes)
  run_parser "${CT_TMP}/long60.jsonl" ""
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  big_bytes=$(read_bytes)

  [ "${big_bytes}" -eq "${small_bytes}" ] || {
    echo "20MB=${small_bytes} 60MB=${big_bytes}"
    return 1
  }
  [ "${big_bytes}" -lt "$(wc -c <"${CT_TMP}/long20.jsonl")" ] || {
    echo "bytes=${big_bytes}"
    return 1
  }
}

@test "a turn start beyond the cap records a parse_error note, never a partial sum" {
  make_two_turns "${CT_TMP}/turns.jsonl"

  run_parser "${CT_TMP}/turns.jsonl" 200
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }

  [ "$(main_field parse_error)" = "True" ] || {
    echo "${output}"
    return 1
  }
  [ "$(main_field input_tokens)" = "None" ] || {
    echo "${output}"
    return 1
  }
  [[ "$(main_field raw_input)" == turn_start_beyond_read_cap:* ]] || {
    echo "${output}"
    return 1
  }
}

@test "an empty transcript records the empty-transcript parse_error note" {
  : >"${CT_TMP}/empty.jsonl"

  run_parser "${CT_TMP}/empty.jsonl" ""
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }

  [ "$(main_field parse_error)" = "True" ] || {
    echo "${output}"
    return 1
  }
  [[ "$(main_field raw_input)" == "empty transcript:"* ]] || {
    echo "${output}"
    return 1
  }
}

@test "a turn start beyond the cap still records each subagent file's row" {
  make_two_turns "${CT_TMP}/turns.jsonl"
  mkdir -p "${CT_TMP}/turns/subagents"
  jq -nc '{type: "assistant", message: {role: "assistant", id: "m-sub", model: "claude-opus-4-8",
    usage: {input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0}}}' \
    >"${CT_TMP}/turns/subagents/agent-x.jsonl"

  run_parser "${CT_TMP}/turns.jsonl" 200
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }

  [ "$(main_field parse_error)" = "True" ] || {
    echo "${output}"
    return 1
  }
  printf '%s\n' "${output}" | jq -e 'select(.kind == "subagent" and .dedup_key == "x" and .input_tokens == 300)' >/dev/null || {
    echo "${output}"
    return 1
  }
}
