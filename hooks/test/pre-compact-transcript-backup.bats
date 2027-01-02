#!/usr/bin/env bats
# pre-compact-transcript-backup.bats — the transcript copy pre-compact.sh keeps in compact-backups:
# a tail bounded by PRECOMPACT_BACKUP_TAIL_BYTES that starts at a whole line, a retention step
# bounded by both the copy count and the kind's total size, and the session ids it is named after.
# Also the input record: one line of key names per compaction, which never costs a copy.

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
HOOK_SH="${HOOKS_DIR}/pre-compact.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  PC_TMP="$(mktemp -d)"
  PC_HOME="${PC_TMP}/home"
  BACKUPS="${PC_HOME}/.claude/compact-backups"
  mkdir -p "${BACKUPS}"
}

teardown() {
  if ga_guard_path "${PC_TMP:-}"; then rm -rf -- "${PC_TMP:?}"; fi
}

# Run the hook on transcript $1 with copy cap $2 bytes for session $3; DB read disabled, HOME sandboxed.
run_hook() {
  local payload
  payload="$(jq -nc --arg t "${1}" --arg s "${3:-sesBK}" '{session_id:$s, trigger:"auto", transcript_path:$t}')"
  run_payload "${payload}" "${2}"
}

# Run the hook on input $1 with copy cap $2 bytes; DB read disabled, HOME sandboxed.
run_payload() {
  run env -u GA_DATA_ROOT HOME="${PC_HOME}" PRECOMPACT_DB_DISABLE=1 PRECOMPACT_BACKUP_TAIL_BYTES="${2}" \
    bash -c 'cd "$1" && exec bash "$2" <<<"$3"' _ "${PC_TMP}" "${HOOK_SH}" "${1}"
}

# $2 JSON lines of about $3 bytes each into $1.
make_transcript() {
  python3 - "$1" "$2" "$3" <<'PY'
import json
import sys
path, count, width = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
with open(path, "w", encoding="utf-8") as f:
    for i in range(count):
        f.write(json.dumps({"n": i, "pad": "é" * (width // 2)}, ensure_ascii=False) + "\n")
PY
}

new_copy() {
  find "${BACKUPS}" -maxdepth 1 -name '*_sesBK.jsonl' -print
}

@test "a copy of a transcript larger than the cap is a whole-line suffix no larger than the cap" {
  local tr="${PC_TMP}/t.jsonl"
  make_transcript "${tr}" 50 100

  run_hook "${tr}" 1000
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }

  local copy size
  copy="$(new_copy)"
  [ -s "${copy}" ] || {
    echo "no copy: ${output}"
    return 1
  }
  size=$(wc -c <"${copy}")
  [ "${size}" -le 1000 ] || {
    echo "size=${size}"
    return 1
  }
  python3 - "${tr}" "${copy}" <<'PY'
import sys
whole, copy = (open(p, "rb").read() for p in sys.argv[1:3])
assert whole.endswith(copy), "copy is not the transcript's tail"
assert whole[len(whole) - len(copy) - 1:len(whole) - len(copy)] == b"\n", "copy starts mid-line"
PY
}

@test "a transcript within the cap is copied whole, and one line longer than the cap leaves no copy" {
  local small="${PC_TMP}/small.jsonl" wide="${PC_TMP}/wide.jsonl"
  make_transcript "${small}" 3 100
  make_transcript "${wide}" 1 3000

  run_hook "${small}" 1000
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  cmp -s "${small}" "$(new_copy)" || {
    echo "small transcript not copied whole"
    return 1
  }

  find "${BACKUPS}" -maxdepth 1 -name '*.jsonl' -exec mv {} "${PC_TMP}/" \;
  run_hook "${wide}" 1000
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  [ -z "$(new_copy)" ] || {
    echo "a copy of a cut line was kept"
    return 1
  }
  [[ "${output}" == *"kept no copy"* ]] || {
    echo "no warning for the missing copy: ${output}"
    return 1
  }
}

@test "retention never deletes the newest copy of a kind, whatever its size" {
  local tr="${PC_TMP}/t.jsonl"
  make_transcript "${tr}" 3 100

  run_hook "${tr}" 10
  [ "${status}" -eq 0 ] || {
    echo "${output}"
    return 1
  }
  [ -n "$(find "${BACKUPS}" -maxdepth 1 -name '*_sesBK_survival.md' -size +50c -print)" ] || {
    echo "the newest survival packet, larger than five caps, was pruned"
    return 1
  }
}

@test "retention keeps at most five copies and drops older copies past five caps of total size" {
  local tr="${PC_TMP}/t.jsonl" row count bytes i
  make_transcript "${tr}" 5 100
  for row in "7 200" "3 3000"; do
    find "${BACKUPS}" -maxdepth 1 -name '*.jsonl' -exec mv {} "${PC_TMP}/" \;
    count="${row% *}"
    bytes="${row#* }"
    for ((i = 1; i <= count; i++)); do
      head -c "${bytes}" /dev/zero >"${BACKUPS}/2000-01-0${i}_00-00-00_old${i}.jsonl"
      touch -t "20000101000${i}" "${BACKUPS}/2000-01-0${i}_00-00-00_old${i}.jsonl"
    done

    run_hook "${tr}" 1000
    [ "${status}" -eq 0 ] || {
      echo "${row}: ${output}"
      return 1
    }

    local kept total
    kept=$(find "${BACKUPS}" -maxdepth 1 -name '*.jsonl' | wc -l)
    total=$(find "${BACKUPS}" -maxdepth 1 -name '*.jsonl' -exec cat {} + | wc -c)
    [ "${kept}" -le 5 ] || {
      echo "${row}: kept=${kept}"
      return 1
    }
    [ "${total}" -le 5000 ] || {
      echo "${row}: total=${total}"
      return 1
    }
    [ -n "$(new_copy)" ] || {
      echo "${row}: newest copy pruned"
      return 1
    }
  done
}

# Every path of the sandbox and every file's checksum: a run that touched nothing leaves it unchanged.
get_sandbox_state() {
  (cd -- "${PC_TMP}" && find . -print | LC_ALL=C sort && find . -type f -exec cksum {} + | LC_ALL=C sort)
}

@test "only a path-safe session id is backed up, any other one changes no file" {
  local sid='3f2a9c1e-7b40-4d8e-9a11-5c6d7e8f9012' stamp='2026-01-02_03-04-05'
  local own="${PC_TMP}/own.jsonl" other="${PC_TMP}/other.jsonl"
  make_transcript "${own}" 3 100
  make_transcript "${other}" 4 100
  # a fixed clock → the directory below is the one a crafted id's path goes through, so it resolves
  mkdir -p "${PC_TMP}/bin" "${PC_HOME}/victim" "${BACKUPS}/${stamp}_x"
  printf '#!/bin/sh\necho %s\n' "${stamp}" >"${PC_TMP}/bin/date"
  chmod +x "${PC_TMP}/bin/date"
  export PATH="${PC_TMP}/bin:${PATH}"

  run_hook "${own}" 1000 "${sid}"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "ordinary id: status ${status}, output: ${output}"
    return 1
  }
  cmp -s "${own}" "${BACKUPS}/${stamp}_${sid}.jsonl" || {
    echo "ordinary id: transcript not backed up"
    return 1
  }
  grep -qx "session: ${sid}" "${BACKUPS}/${stamp}_${sid}_survival.md" || {
    echo "ordinary id: no survival packet"
    return 1
  }

  local -a rows=(
    "parent-directory parts|x/../../../victim/settings"
    "an absolute path|${PC_HOME}/victim/settings"
    "another session's id with a separator in it|${sid%%-*}/-${sid#*-}"
    "another session's id with a dot in it|${sid}."
  )
  local row name id before after
  before="$(get_sandbox_state)"
  for row in "${rows[@]}"; do
    IFS='|' read -r name id <<<"${row}"
    run_hook "${other}" 1000 "${id}"
    after="$(get_sandbox_state)"
    [[ "${after}" == "${before}" ]] || {
      echo "${name} changed the sandbox:"
      diff <(printf '%s\n' "${before}") <(printf '%s\n' "${after}") || true
      return 1
    }
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
  done
}

# Runs the hook on an input whose every value starts with `val-`, but for the event.
# Args: $1=transcript file name $2=extra keys as a JSON object
run_valued_input() {
  local payload
  payload="$(jq -cn --arg file "${1}" --argjson extra "${2}" \
    '{session_id: "val-session", transcript_path: "/val-dir/\($file)", cwd: "/val-cwd", hook_event_name: "PreCompact",
      trigger: "val-trigger"} + $extra')"
  run_payload "${payload}" 1000
}

@test "each compaction adds one line of input key names and no value to the diagnostic log" {
  local log="${PC_HOME}/.glass-atrium/logs/pre-compact.diag.log" row file extra want got
  local rows=(
    'val-session.jsonl|{"custom_instructions":"val-text"}|transcript_is_session=true keys=custom_instructions,cwd,hook_event_name,session_id,transcript_path,trigger'
    'val-other.jsonl|{"agent_id":"val-id","agent_type":"val-type"}|transcript_is_session=false keys=agent_id,agent_type,cwd,hook_event_name,session_id,transcript_path,trigger'
    'val-session.jsonl|{"odd key\nval":{"val-nested":1}}|transcript_is_session=true keys=cwd,hook_event_name,odd?key?val,session_id,transcript_path,trigger'
  )
  mkdir -p -- "${log%/*}"
  for row in "${rows[@]}"; do
    IFS='|' read -r file extra want <<<"${row}"
    : >"${log}"
    run_valued_input "${file}" "${extra}"
    got="$(cat -- "${log}")"
    [[ "${status}" -eq 0 && "${got}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z\ COMPACT-INPUT\ (.*)$ && "${BASH_REMATCH[1]}" == "${want}" ]] || {
      printf 'status %s\nwant %s\ngot  %s\noutput %s\n' "${status}" "${want}" "${got}" "${output}"
      return 1
    }
  done
}

@test "a diagnostic log that cannot be written costs neither the copy nor the packet, and the hook stays silent" {
  local tr="${PC_TMP}/t.jsonl"
  make_transcript "${tr}" 3 100
  mkdir -p "${PC_HOME}/.glass-atrium"
  printf 'a file where the folder belongs\n' >"${PC_HOME}/.glass-atrium/logs"

  run_hook "${tr}" 1000
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
  cmp -s "${tr}" "$(new_copy)" || {
    echo "transcript not copied"
    return 1
  }
  [ -n "$(find "${BACKUPS}" -maxdepth 1 -name '*_sesBK_survival.md' -size +0c -print)" ] || {
    echo "no survival packet"
    return 1
  }
}

@test "a diagnostic log past its size cap is emptied before the next line" {
  local log="${PC_HOME}/.glass-atrium/logs/pre-compact.diag.log"
  mkdir -p -- "${log%/*}"
  head -c 1048577 /dev/zero >"${log}"
  run_valued_input val-session.jsonl '{}'
  [[ "$(wc -c <"${log}")" -lt 1000 && "$(cat -- "${log}")" == *' COMPACT-INPUT '* ]]
}
