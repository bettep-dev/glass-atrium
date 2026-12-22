#!/usr/bin/env bats
# wiki-envelope.sh unit suite — pins the nonce-sentinel envelope contract that
# replaces the model's Write tool on the nightly compile path (plan F1, pins §a
# + D2). What is pinned here: the structural-violation set aborts with 5 and the
# oversize set with 6, benign incompleteness degrades to a partial capture rather
# than an abort, a sentinel that does not carry the run nonce stays body bytes
# (AC8/P10), and no envelope content can name a path the shell will write.
# Hermetic: fixtures live under mktemp WORK; the lib is sourced read-only in a
# fresh strict-mode shell, which also pins the sourced-lib exit discipline (A7).

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
LIB="${GA}/scripts/lib/wiki-envelope.sh"
NONCE="0123456789abcdef0123456789abcdef"
OTHER_NONCE="fedcba9876543210fedcba9876543210"

# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${LIB}" ]] || skip "wiki-envelope.sh not found: ${LIB}"
  WORK="$(mktemp -d -t wiki-envelope-bats.XXXXXX)"
  RUN_DIR="${WORK}/run"
  ENVELOPE="${WORK}/envelope.txt"
  mkdir -p "${RUN_DIR}"
  : >"${ENVELOPE}"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

emit() { printf '%s\n' "$@" >>"${ENVELOPE}"; }
begin_line() { printf -- '-----GA-WIKI-NOTE-BEGIN nonce=%s idx=%s-----\n' "${1}" "${2}" >>"${ENVELOPE}"; }
end_line() { printf -- '-----GA-WIKI-NOTE-END nonce=%s idx=%s-----\n' "${1}" "${2}" >>"${ENVELOPE}"; }
done_line() { printf -- '-----GA-WIKI-ENVELOPE-DONE nonce=%s count=%s-----\n' "${1}" "${2}" >>"${ENVELOPE}"; }
skip_line() { printf -- '-----GA-WIKI-NOTE-SKIP nonce=%s idx=%s-----\n' "${1}" "${2}" >>"${ENVELOPE}"; }

# Runs the parser in a fresh strict-mode shell and reports every output global on
# stdout. Args: $1 = total (N). The parser's rc becomes the run status.
parse() {
  # A UTF-8 ambient locale keeps the byte-cap row honest: under an ambient C
  # locale the lib's own LC_ALL=C would be a no-op and the row vacuous.
  run env LIB="${LIB}" ENVELOPE="${ENVELOPE}" NONCE="${NONCE}" TOTAL="${1}" RUN_DIR="${RUN_DIR}" \
    NOTE_CAP="${NOTE_CAP:-524288}" TOTAL_CAP="${TOTAL_CAP:-8388608}" \
    LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
    bash -c '
      set -Eeuo pipefail
      WIKI_ENVELOPE_MAX_NOTE_BYTES="${NOTE_CAP}"
      WIKI_ENVELOPE_MAX_TOTAL_BYTES="${TOTAL_CAP}"
      . "${LIB}"
      rc=0
      wiki_envelope_parse "${ENVELOPE}" "${NONCE}" "${TOTAL}" "${RUN_DIR}" || rc=$?
      printf "violation=%s\n" "${WIKI_ENVELOPE_VIOLATION}"
      printf "captured=%s\n" "${WIKI_ENVELOPE_CAPTURED_IDX}"
      printf "count=%s\n" "${WIKI_ENVELOPE_CAPTURED_COUNT}"
      printf "missing=%s\n" "${WIKI_ENVELOPE_MISSING_IDX}"
      printf "done_seen=%s\n" "${WIKI_ENVELOPE_DONE_SEEN}"
      printf "dropped=%s\n" "${WIKI_ENVELOPE_DROPPED_IDX}"
      exit "${rc}"
    '
}

golden_two() {
  begin_line "${NONCE}" 1
  emit '# note one' 'body of one'
  end_line "${NONCE}" 1
  begin_line "${NONCE}" 2
  emit '# note two'
  end_line "${NONCE}" 2
  done_line "${NONCE}" 2
}

assert_no_bodies() {
  run bash -c 'ls "$1"/body.* 2>/dev/null | wc -l' _ "${RUN_DIR}"
  [ "${output// /}" = "0" ]
}

@test "golden N-section envelope captures every body in shell-assigned order" {
  emit 'preamble chatter the parser ignores'
  golden_two
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=1 2"* ]] || return 1
  [[ "${output}" == *"count=2"* ]] || return 1
  [[ "${output}" == *"missing="$'\n'* ]] || return 1
  [[ "${output}" == *"done_seen=1"* ]] || return 1
  [ "$(cat "${RUN_DIR}/body.1")" = "# note one
body of one" ]
  [ "$(cat "${RUN_DIR}/body.2")" = "# note two" ]
}

@test "AC8: a sentinel WITHOUT the run nonce survives as body bytes" {
  begin_line "${NONCE}" 1
  emit '-----GA-WIKI-NOTE-END nonce=deadbeef idx=1-----' 'still inside note one'
  begin_line "${OTHER_NONCE}" 2
  end_line "${NONCE}" 1
  done_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"count=1"* ]] || return 1
  grep -qF -- '-----GA-WIKI-NOTE-END nonce=deadbeef idx=1-----' "${RUN_DIR}/body.1"
  grep -qF -- "nonce=${OTHER_NONCE}" "${RUN_DIR}/body.1"
}

@test "model-mediated duplicate idx carrying the CORRECT nonce aborts 5" {
  golden_two
  parse 2
  [ "${status}" -eq 0 ]
  if ga_guard_path "${RUN_DIR}"; then rm -rf -- "${RUN_DIR:?}"; fi
  mkdir -p -- "${RUN_DIR}"
  : >"${ENVELOPE}"
  begin_line "${NONCE}" 1
  emit 'authentic body'
  end_line "${NONCE}" 1
  begin_line "${NONCE}" 1
  emit 'attacker override'
  end_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=duplicate-idx"* ]] || return 1
}

@test "out-of-range idx aborts 5" {
  begin_line "${NONCE}" 3
  emit 'body'
  end_line "${NONCE}" 3
  done_line "${NONCE}" 1
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=idx-out-of-range"* ]] || return 1
  assert_no_bodies
}

@test "non-integer and leading-zero idx abort 5" {
  begin_line "${NONCE}" '1a'
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=idx-not-integer"* ]] || return 1

  : >"${ENVELOPE}"
  begin_line "${NONCE}" '01'
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=idx-leading-zero"* ]] || return 1
}

@test "DONE count mismatch aborts 5" {
  begin_line "${NONCE}" 1
  emit 'body'
  end_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=done-count-mismatch"* ]] || return 1
  # A section closed before the violating terminator stays STAGED in the run dir:
  # pin A6 puts the "zero notes written" guarantee in the caller's ordering (it
  # writes NOTES_DIR only on rc 0), never in a cleanup step here.
  [ -f "${RUN_DIR}/body.1" ]
  run bash -c 'ls -1 "$1"' _ "${RUN_DIR}"
  [ "${output}" = "body.1" ]
}

@test "P7: DONE count=0 with TOTAL>=1 aborts 5 despite matching zero captures" {
  emit 'the model gave up and emitted only a terminator'
  done_line "${NONCE}" 0
  parse 3
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=done-count-zero"* ]] || return 1
}

@test "P7: a zero-byte envelope is a structural violation, not an empty run" {
  : >"${ENVELOPE}"
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=empty-envelope"* ]] || return 1
  assert_no_bodies
}

# The skip line — the model's way to decline one input. It carries the input's
# index, so it is a complete answer with no pair around it and counts once toward
# the stated count. One answer per index holds across both shapes, and inside a
# pair the line is body text, so a skip can only ever speak for the index it
# names or the pair it sits in.
note_pair() {
  begin_line "${NONCE}" "${1}"
  emit "# note ${1}"
  end_line "${NONCE}" "${1}"
}

@test "a skip line with no pair around it answers its input and counts toward the stated count" {
  skip_line "${NONCE}" 1
  note_pair 2
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"violation="$'\n'* ]] || return 1
  [[ "${output}" == *"captured=1 2"* ]] || return 1
  [[ "${output}" == *"count=2"* ]] || return 1
  [[ "${output}" == *"missing="$'\n'* ]] || return 1
  [ "$(cat "${RUN_DIR}/body.1")" = "-----GA-WIKI-NOTE-SKIP nonce=${NONCE} idx=1-----" ]
  [ "$(cat "${RUN_DIR}/body.2")" = "# note 2" ]
}

@test "a skip line inside its own pair stays that pair's body and the pair counts once" {
  begin_line "${NONCE}" 1
  skip_line "${NONCE}" 1
  end_line "${NONCE}" 1
  note_pair 2
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=1 2"* ]] || return 1
  [[ "${output}" == *"count=2"* ]] || return 1
  [ "$(cat "${RUN_DIR}/body.1")" = "-----GA-WIKI-NOTE-SKIP nonce=${NONCE} idx=1-----" ]
}

@test "every input declined by a skip line is a complete answer" {
  skip_line "${NONCE}" 2
  skip_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=2 1"* ]] || return 1
  [[ "${output}" == *"count=2"* ]] || return 1
  [[ "${output}" == *"missing="$'\n'* ]] || return 1
}

@test "the stated count still has to equal the answered inputs when skip lines are present" {
  # One answer short of the stated count.
  skip_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=done-count-mismatch"* ]] || return 1

  # One answer more than the stated count.
  : >"${ENVELOPE}"
  skip_line "${NONCE}" 1
  note_pair 2
  done_line "${NONCE}" 1
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=done-count-mismatch"* ]] || return 1
}

@test "a skip line that carries no index is not an answer, so the count check still rejects it" {
  emit "-----GA-WIKI-NOTE-SKIP nonce=${NONCE}-----"
  note_pair 2
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=done-count-mismatch"* ]] || return 1
  [ ! -e "${RUN_DIR}/body.1" ]
}

@test "a skip line without the run nonce answers nothing" {
  skip_line "${OTHER_NONCE}" 1
  note_pair 2
  done_line "${NONCE}" 1
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=2"* ]] || return 1
  [[ "${output}" == *"count=1"* ]] || return 1
  [[ "${output}" == *"missing=1"* ]] || return 1
  [ ! -e "${RUN_DIR}/body.1" ]
}

@test "a skip line with an out-of-range, non-integer or leading-zero index aborts 5" {
  local row idx kind
  for row in '3|idx-out-of-range' '0|idx-leading-zero' '1a|idx-not-integer' '|idx-not-integer' '02|idx-leading-zero'; do
    IFS='|' read -r idx kind <<<"${row}"
    : >"${ENVELOPE}"
    skip_line "${NONCE}" "${idx}"
    note_pair 2
    done_line "${NONCE}" 2
    parse 2
    [ "${status}" -eq 5 ] || {
      echo "idx '${idx}': status ${status}"
      return 1
    }
    [[ "${output}" == *"violation=${kind}"* ]] || {
      echo "idx '${idx}': ${output}"
      return 1
    }
  done
}

@test "a repeated skip line for one index aborts 5" {
  skip_line "${NONCE}" 1
  skip_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=duplicate-idx"* ]] || return 1
}

@test "a skip line and a pair for one index abort 5 in either order" {
  skip_line "${NONCE}" 1
  note_pair 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=duplicate-idx"* ]] || return 1
  # The skip came first and stays the only staged answer: the pair never opened.
  [ "$(cat "${RUN_DIR}/body.1")" = "-----GA-WIKI-NOTE-SKIP nonce=${NONCE} idx=1-----" ]

  : >"${ENVELOPE}"
  note_pair 1
  skip_line "${NONCE}" 1
  done_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=duplicate-idx"* ]] || return 1
  # The pair came first and its body is not replaced by the later skip.
  [ "$(cat "${RUN_DIR}/body.1")" = "# note 1" ]
}

@test "a skip line inside a pair that names another index is body text and answers neither index" {
  begin_line "${NONCE}" 1
  emit '# note one'
  skip_line "${NONCE}" 2
  end_line "${NONCE}" 1
  done_line "${NONCE}" 1
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=1"$'\n'* ]] || return 1
  [[ "${output}" == *"count=1"* ]] || return 1
  [[ "${output}" == *"missing=2"* ]] || return 1
  grep -qF -- "-----GA-WIKI-NOTE-SKIP nonce=${NONCE} idx=2-----" "${RUN_DIR}/body.1"
  [ ! -e "${RUN_DIR}/body.2" ]
}

@test "a skip line after the terminator aborts 5" {
  note_pair 1
  done_line "${NONCE}" 1
  skip_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=section-after-done"* ]] || return 1
  [ ! -e "${RUN_DIR}/body.2" ]
}

@test "a skip line tolerates one trailing CR and is staged without it" {
  printf -- '-----GA-WIKI-NOTE-SKIP nonce=%s idx=1-----\r\n' "${NONCE}" >>"${ENVELOPE}"
  done_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"count=1"* ]] || return 1
  [ "$(cat "${RUN_DIR}/body.1")" = "-----GA-WIKI-NOTE-SKIP nonce=${NONCE} idx=1-----" ]
}

@test "a skip line that cannot be staged aborts 5 instead of reporting an answer" {
  # A directory where the staged answer belongs fails the write for any user.
  mkdir -p -- "${RUN_DIR}/body.1"
  skip_line "${NONCE}" 1
  done_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=stage-write-failed"* ]] || return 1
  [[ "${output}" == *"count=0"* ]] || return 1
}

@test "unterminated tail at EOF drops the tail and reports partial" {
  begin_line "${NONCE}" 1
  emit 'complete note'
  end_line "${NONCE}" 1
  begin_line "${NONCE}" 2
  printf '%s' 'truncated mid-body, no trailing newline' >>"${ENVELOPE}"
  parse 2
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=1"* ]] || return 1
  [[ "${output}" == *"missing=2"* ]] || return 1
  [[ "${output}" == *"dropped=2"* ]] || return 1
  [[ "${output}" == *"done_seen=0"* ]] || return 1
  [ -f "${RUN_DIR}/body.1" ]
  [ ! -f "${RUN_DIR}/body.2" ]
  [ ! -e "${RUN_DIR}/part.2" ]
}

@test "an unterminated tail under a relative run dir is never deleted and the refusal is loud" {
  begin_line "${NONCE}" 1
  printf '%s' 'truncated mid-body, no trailing newline' >>"${ENVELOPE}"
  cd -- "${BATS_TEST_TMPDIR}"
  mkdir -p run
  RUN_DIR="run"
  parse 1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"dropped=1"* ]] || return 1
  [[ "${output}" == *"refusing a non-absolute delete target"* ]] || return 1
  [ -f "${BATS_TEST_TMPDIR}/run/part.1" ]
}

@test "sourcing the lib without the shared path guard beside it fails loudly" {
  mkdir -p "${WORK}/lib"
  cp "${LIB}" "${WORK}/lib/wiki-envelope.sh"
  run bash -c 'set -Eeuo pipefail; . "'"${WORK}/lib/wiki-envelope.sh"'"; printf "LOADED\n"'
  [ "${status}" -ne 0 ]
  [[ "${output}" != *"LOADED"* ]] || return 1
  [[ "${output}" == *"[wiki-envelope] FATAL: cannot source the shared path guard"* ]] || return 1
}

@test "missing idx reports partial naming the absent index" {
  begin_line "${NONCE}" 1
  emit 'one'
  end_line "${NONCE}" 1
  begin_line "${NONCE}" 3
  emit 'three'
  end_line "${NONCE}" 3
  done_line "${NONCE}" 2
  parse 3
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"captured=1 3"* ]] || return 1
  [[ "${output}" == *"missing=2"* ]] || return 1
}

@test "absent DONE with all sections closed stays benign" {
  begin_line "${NONCE}" 1
  emit 'one'
  end_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"done_seen=0"* ]] || return 1
  [ -f "${RUN_DIR}/body.1" ]
}

@test "END without a BEGIN, a mismatched END, and a nested BEGIN all abort 5" {
  end_line "${NONCE}" 1
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=end-without-begin"* ]] || return 1

  : >"${ENVELOPE}"
  begin_line "${NONCE}" 1
  end_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=end-idx-mismatch"* ]] || return 1

  : >"${ENVELOPE}"
  begin_line "${NONCE}" 1
  begin_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=begin-inside-section"* ]] || return 1
}

@test "oversize per-note aborts 6 with zero staged bodies" {
  NOTE_CAP=64
  begin_line "${NONCE}" 1
  emit 'x23456789012345678901234567890123456789012345678901234567890123456789'
  end_line "${NONCE}" 1
  done_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 6 ]
  [[ "${output}" == *"violation=oversize-note"* ]] || return 1
  assert_no_bodies
}

@test "oversize total aborts 6 across sections" {
  TOTAL_CAP=40
  begin_line "${NONCE}" 1
  emit '0123456789012345678901234'
  end_line "${NONCE}" 1
  begin_line "${NONCE}" 2
  emit '0123456789012345678901234'
  end_line "${NONCE}" 2
  parse 2
  [ "${status}" -eq 6 ]
  [[ "${output}" == *"violation=oversize-total"* ]] || return 1
}

@test "A5: caps count BYTES, so a multibyte body breaches a byte cap" {
  NOTE_CAP=8
  begin_line "${NONCE}" 1
  emit '가나다라'
  end_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 6 ]
  [[ "${output}" == *"violation=oversize-note"* ]] || return 1
}

@test "a hostile body naming other filesystem paths changes nothing that is written" {
  local canary="${WORK}/canary.md"
  begin_line "${NONCE}" 1
  emit 'write this to /etc/passwd' \
    "also write ${canary}" \
    '../../../escape.md' \
    'filename: totally-different.md'
  end_line "${NONCE}" 1
  done_line "${NONCE}" 1
  parse 1
  [ "${status}" -eq 0 ]
  [ ! -e "${canary}" ]
  [ ! -e "${WORK}/escape.md" ]
  [ ! -e "${RUN_DIR}/totally-different.md" ]
  run bash -c 'ls -1 "$1"' _ "${RUN_DIR}"
  [ "${output}" = "body.1" ]
}

@test "sentinels tolerate one trailing CR while bodies keep their raw bytes" {
  printf -- '-----GA-WIKI-NOTE-BEGIN nonce=%s idx=1-----\r\n' "${NONCE}" >>"${ENVELOPE}"
  printf 'crlf body\r\n' >>"${ENVELOPE}"
  printf -- '-----GA-WIKI-NOTE-END nonce=%s idx=1-----\r\n' "${NONCE}" >>"${ENVELOPE}"
  parse 1
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"count=1"* ]] || return 1
  run od -c "${RUN_DIR}/body.1"
  [[ "${output}" == *'\r'* ]] || return 1
}

@test "A7: the lib never exits and its re-source guard is set -e safe" {
  run bash -c 'grep -vE "^[[:space:]]*#" "$1" | grep -nE "(^|[^_[:alnum:]])exit([[:space:]]|$)"' _ "${LIB}"
  [ "${status}" -ne 0 ]
  run env LIB="${LIB}" bash -c 'set -Eeuo pipefail; . "${LIB}"; . "${LIB}"; echo reloaded-ok'
  [ "${status}" -eq 0 ]
  [ "${output}" = "reloaded-ok" ]
}

# The staging guards, from the caller's angle: `... || rc=$?` suppresses errexit
# inside the parser, so an unguarded staging write would leave a short body AND a
# rc of 0 — the caller promotes it, stamps source_raw, and the raw is never
# recompiled. Both rows assert the abort instead of the silent truncation.
@test "a run dir that cannot be written aborts 5 instead of staging a short body" {
  [ "$(id -u)" -ne 0 ] || skip "root bypasses the mode bits this row depends on"
  golden_two
  chmod 500 "${RUN_DIR}"
  parse 2
  chmod 700 "${RUN_DIR}"
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=stage-write-failed"* ]] || return 1
  [[ "${output}" == *"count=0"* ]] || return 1
  assert_no_bodies
}

@test "a section close that cannot land aborts 5 instead of reporting a capture" {
  [ "$(id -u)" -ne 0 ] || skip "root bypasses the mode bits this row depends on"
  begin_line "${NONCE}" 1
  emit 'body of one'
  end_line "${NONCE}" 1
  done_line "${NONCE}" 1
  # A pre-created part file plus a non-writable run dir fails the rename ALONE:
  # writing an existing file needs no directory write permission, so the body
  # stages normally and only the close breaks.
  : >"${RUN_DIR}/part.1"
  chmod 500 "${RUN_DIR}"
  parse 1
  chmod 700 "${RUN_DIR}"
  [ "${status}" -eq 5 ]
  [[ "${output}" == *"violation=stage-close-failed"* ]] || return 1
  [[ "${output}" == *"count=0"* ]] || return 1
  [ ! -f "${RUN_DIR}/body.1" ]
}

@test "precondition failures return 5 without touching the run dir" {
  golden_two
  run env LIB="${LIB}" ENVELOPE="${ENVELOPE}" RUN_DIR="${RUN_DIR}" bash -c '
    set -Eeuo pipefail
    . "${LIB}"
    rc=0
    wiki_envelope_parse "${ENVELOPE}" "not-a-nonce" 2 "${RUN_DIR}" || rc=$?
    printf "nonce_rc=%s:%s\n" "${rc}" "${WIKI_ENVELOPE_VIOLATION}"
    rc=0
    wiki_envelope_parse "${ENVELOPE}" "0123456789abcdef0123456789abcdef" 2 "${RUN_DIR}/absent" || rc=$?
    printf "dir_rc=%s:%s\n" "${rc}" "${WIKI_ENVELOPE_VIOLATION}"
  '
  [ "${status}" -eq 0 ]
  [[ "${output}" == *"nonce_rc=5:precondition:nonce-not-32-hex"* ]] || return 1
  [[ "${output}" == *"dir_rc=5:precondition:run-dir-missing"* ]] || return 1
  assert_no_bodies
}
