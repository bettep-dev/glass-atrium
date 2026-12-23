#!/usr/bin/env bats
# cost-tracker-turn-read.bats — the current-turn read of cost-tracker.sh's parser: a newest-first scan
# back to the last real user message, bounded by a byte cap (COST_TRACKER_READ_CAP_BYTES, default
# CAP_BYTES in lib/transcript_tail.py). A turn whose start lies beyond the cap is recorded as a
# parse_error note, never as a partial sum.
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

# Run the sliced parser. $1=transcript $2=read cap bytes (empty → the default cap).
run_parser() {
  local body
  body="$(sed -n "/^PARSED=\$(DATE/,/^' 2>/p" "${HOOK_SH}" | sed -n "/python3 -I -S -c '/,/^' 2>/p" | sed '1d;$d')"
  printf '%s\n' "${body}" >"${CT_TMP}/parser.py"
  : >"${READ_LOG}"
  run env DATE="2026-12-16" TIME="01:00:00" SESSION_ID="sess-turn-read" \
    TRANSCRIPT_PATH="${1}" COST_TRACKER_TODAY="2026-12-16" COST_TRACKER_READ_CAP_BYTES="${2}" \
    PRICING_LIB_DIR="${HOOKS_DIR}/lib" PRICING_REMOTE_DISABLE=1 HOME="${CT_TMP}" GA_DATA_ROOT="${CT_TMP}/.glass-atrium" \
    READ_TARGET="${1##*/}" READ_BYTES_FILE="${READ_LOG}" \
    python3 -I -S "${SHIM_DIR}/count_read.py" "${CT_TMP}/parser.py"
}

read_bytes() {
  local sum=0 n
  while IFS= read -r n; do
    sum=$((sum + n))
  done <"${READ_LOG}"
  printf '%s\n' "${sum}"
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

@test "a turn inside the cap sums its distinct messages back to the last real user message" {
  local row
  for row in lf crlf; do
    make_two_turns "${CT_TMP}/turns-${row}.jsonl" "${row}"
    run_parser "${CT_TMP}/turns-${row}.jsonl" ""
    [ "${status}" -eq 0 ] || {
      echo "${row}: ${output}"
      return 1
    }
    [ "$(main_field input_tokens)" = "15" ] || {
      echo "${row}: ${output}"
      return 1
    }
    [ "$(main_field output_tokens)" = "27" ] || {
      echo "${row}: ${output}"
      return 1
    }
    [ "$(main_field num_turns)" = "2" ] || {
      echo "${row}: ${output}"
      return 1
    }
    [ "$(main_field dedup_key)" = "u-cur" ] || {
      echo "${row}: ${output}"
      return 1
    }
  done
}

@test "bytes read for the current turn do not grow with the transcript beyond the default cap" {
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
