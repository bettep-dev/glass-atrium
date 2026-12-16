#!/usr/bin/env bats
# pre-compact-transcript-backup.bats — the transcript copy pre-compact.sh keeps in compact-backups:
# a tail bounded by PRECOMPACT_BACKUP_TAIL_BYTES that starts at a whole line, and a retention step
# bounded by both the copy count and the kind's total size.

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

# Run the hook on transcript $1 with copy cap $2 bytes; DB read disabled, HOME sandboxed.
run_hook() {
  local payload
  payload="$(jq -nc --arg t "${1}" '{session_id:"sesBK", trigger:"auto", transcript_path:$t}')"
  run env -u GA_DATA_ROOT HOME="${PC_HOME}" PRECOMPACT_DB_DISABLE=1 PRECOMPACT_BACKUP_TAIL_BYTES="${2}" \
    bash -c 'cd "$1" && exec bash "$2" <<<"$3"' _ "${PC_TMP}" "${HOOK_SH}" "${payload}"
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
