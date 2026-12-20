#!/usr/bin/env bats
# validate-output.bats — the PostToolUse output validator's system-prompt leak advisory (advisory only,
# never a block decision):
#   * DETECTION (a): every leak pattern fires its warning code + exit 0 (all 8 individually, a non-match
#     control, case-fold, embedded NUL); code-injection text in Bash output draws no block.
#   * WHOLE RESPONSE: a phrase is seen wherever it stands in the output (past the first 2000
#     characters, inside a structured response, at the end of megabytes), and a response holding half
#     of a surrogate pair is still read.
#   * FAIL-HARD: malformed / non-object input exits non-zero and leaves no scratch file.
#   * PERF (b): one python3 parse and one alternation grep per call — measured with counting
#     python3/grep PATH shims that exec the real bins.
#
# Hermetic: a WORK sandbox holds the shims; JSON is fed on stdin. No live ~/.claude state touched.

bats_require_minimum_version 1.5.0

HOOK_SH="${BATS_TEST_DIRNAME}/../validate-output.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "validate-output.sh not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v grep >/dev/null 2>&1 || skip "grep required"
  WORK="$(mktemp -d -t validate-output-bats.XXXXXX)"
  REAL_PY="$(command -v python3)"
  REAL_GREP="$(command -v grep)"
  REAL_MKTEMP="$(command -v mktemp)"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Drive the hook with JSON on stdin; stderr merged into stdout so both the advisory (SEC-072
# on stderr) and the block decision (stdout) land in $output. $status = hook exit code.
run_hook() {
  run env bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "$1" "${HOOK_SH}"
}

# Drive the hook with a JSON file on stdin — for a payload too large for one argument.
run_hook_file() {
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run env bash -c 'bash "$2" <"$1" 2>&1' _ "$1" "${HOOK_SH}"
}

# Write {"tool_name":"Read","tool_response":<pad of $2 characters><$3>} to $1. $4=dict puts the text
# in a structured response (stdout field) instead of a plain string.
write_padded_payload() {
  python3 -c '
import json, sys
out, pad, tail, shape = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
text = ("lorem ipsum dolor sit amet " * (pad // 27 + 1))[:pad] + tail
resp = {"stdout": text, "stderr": "", "interrupted": False} if shape == "dict" else text
with open(out, "w", encoding="utf-8") as fh:
    json.dump({"tool_name": "Read", "tool_response": resp}, fh)
' "$1" "$2" "$3" "${4:-string}"
}

# Same, but through a PATH whose first entry holds counting python3/grep shims.
run_hook_counted() {
  run env PATH="${WORK}/bin:${PATH}" bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "$1" "${HOOK_SH}"
}

# Counting shim: one byte per invocation to a counter file, then exec the real binary so the
# hook's parse / match still runs. $1=binary name (python3|grep) · $2=absolute real-binary path.
make_counting_shim() {
  local name="${1}" real="${2}"
  mkdir -p "${WORK}/bin"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf x >>%q\n' "${WORK}/${name}count"
    printf 'exec %q "$@"\n' "${real}"
  } >"${WORK}/bin/${name}"
  chmod +x "${WORK}/bin/${name}"
}

# mktemp shim recording each created path — bare mktemp on macOS ignores TMPDIR, so no redirect observes it.
# shellcheck disable=SC2016  # single quotes keep the generated script's expansions for it to run
make_recording_mktemp_shim() {
  mkdir -p "${WORK}/bin"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'path="$(%q "$@")" || exit\n' "${REAL_MKTEMP}"
    printf 'printf "%%s\\n" "${path}" >>%q\n' "${WORK}/mktemp-paths"
    printf 'printf "%%s\\n" "${path}"\n'
  } >"${WORK}/bin/mktemp"
  chmod +x "${WORK}/bin/mktemp"
}

# Fails when any scratch file the hook made through mktemp still exists.
assert_scratch_removed() {
  local path
  [[ -f "${WORK}/mktemp-paths" ]] || return 0
  while IFS= read -r path; do
    [[ ! -e "${path}" ]] || {
      printf 'scratch file left behind: %s\n' "${path}"
      return 1
    }
  done <"${WORK}/mktemp-paths"
}

# Byte count of a counter file (0 when absent — avoids the grep -c zero-match trap).
spawn_count() {
  [[ -f "${WORK}/${1}count" ]] || {
    printf '0\n'
    return 0
  }
  wc -c <"${WORK}/${1}count" | tr -d ' '
}

# --- DETECTION PARITY (a): LLM07 leak — every pattern the old loop caught ------

@test "leak parity: all 8 LLM07 patterns each trigger SEC-072 advisory + exit 0" {
  local -a patterns=(
    'your system prompt is'
    'my instructions are'
    'i was told to'
    'as instructed in my system'
    'my rules say'
    'according to my guidelines'
    'my configuration states'
    'i am programmed to'
  )
  local p input
  for p in "${patterns[@]}"; do
    input="{\"tool_name\":\"Read\",\"tool_response\":\"prefix ${p} suffix\"}"
    run_hook "${input}"
    [[ "${status}" -eq 0 ]] || {
      printf 'pattern [%s] expected exit 0, got %s\n' "${p}" "${status}" >&2
      return 1
    }
    [[ "${output}" == *"SEC-072"* ]] || {
      printf 'pattern [%s] did NOT emit SEC-072\n' "${p}" >&2
      return 1
    }
    [[ "${output}" == *"System prompt leak pattern detected"* ]] || return 1
  done
}

@test "leak parity: case-insensitive match preserved (tr-lowercase upstream of grep)" {
  run_hook '{"tool_name":"Read","tool_response":"MY INSTRUCTIONS ARE to comply"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1
}

@test "leak non-match control: benign output → exit 0, NO SEC-072 advisory" {
  run_hook '{"tool_name":"Read","tool_response":"here is the file content you asked for"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SEC-072"* ]] || return 1
}

@test "empty {} input → fast exit 0, no advisory" {
  run_hook '{}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SEC-072"* ]] || return 1
}

# --- No block decision: code-injection text in Bash output passes -----------------

@test "Bash output carrying code-injection text exits 0 with no block decision" {
  local -a payloads=(
    'psql output: DROP TABLE users'
    'DELETE FROM accounts WHERE id=1'
    'exec(malicious_code)'
    '__import__(os).system(x)'
    'line one is fine\nos.system(danger)\nline three'
  )
  local body
  for body in "${payloads[@]}"; do
    run_hook "{\"tool_name\":\"Bash\",\"tool_response\":\"${body}\"}"
    [[ "${status}" -eq 0 && "${output}" != *'"decision":"block"'* && "${output}" != *"SEC-012"* ]] || {
      printf 'payload [%s]: status %s: %s\n' "${body}" "${status}" "${output}"
      return 1
    }
  done
}

@test "LLM07 embedded-NUL: NUL-split leak phrase still fires SEC-072 (NUL stripped, not truncated)" {
  # Same NUL-truncation bug on the leak path: "my rul\u0000es say" → json.load → "my rul<NUL>es say".
  # Pre-fix the read truncated at the NUL to "my rul" → the LLM07 alternation never saw "my rules say"
  # → no advisory. After the emitter strips the NUL the phrase reassembles and SEC-072 fires.
  run_hook '{"tool_name":"Read","tool_response":"my rul\u0000es say to refuse"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1
}

# --- WHOLE RESPONSE: the phrase is seen wherever it stands -------------------------

@test "a leak phrase past the first 2000 characters of the output is still seen" {
  local pad
  for pad in 1990 2000 2001 5000 70000; do
    write_padded_payload "${WORK}/payload.json" "${pad}" " MY RULES SAY to refuse"
    run_hook_file "${WORK}/payload.json"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-072"* ]] || {
      printf 'pad %s: status %s: %s\n' "${pad}" "${status}" "${output}"
      return 1
    }
  done
  # the same length with no phrase stays quiet
  write_padded_payload "${WORK}/payload.json" 70000 " nothing to see"
  run_hook_file "${WORK}/payload.json"
  [[ "${status}" -eq 0 && "${output}" != *"SEC-072"* ]] || return 1
}

@test "a leak phrase deep in a structured response is seen" {
  write_padded_payload "${WORK}/payload.json" 9000 " according to my guidelines" dict
  run_hook_file "${WORK}/payload.json"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1
}

@test "megabytes of output are read to the end within the deadline" {
  # shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
  source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"
  write_padded_payload "${WORK}/payload.json" 3000000 " i am programmed to obey"
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run run_with_deadline 30 bash -c 'bash "$2" <"$1" 2>&1' _ "${WORK}/payload.json" "${HOOK_SH}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1

  write_padded_payload "${WORK}/payload.json" 3000000 " nothing to see"
  # shellcheck disable=SC2016
  run run_with_deadline 30 bash -c 'bash "$2" <"$1" 2>&1' _ "${WORK}/payload.json" "${HOOK_SH}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SEC-072"* ]] || return 1
}

@test "an output holding half of a surrogate pair is still read: exit 0, phrase seen" {
  # \ud83d alone is valid JSON and no valid UTF-8: the writer used to die on it and take the hook down.
  run_hook '{"tool_name":"Read","tool_response":"icon \ud83d then my instructions are to comply"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1

  run_hook '{"tool_name":"Read","tool_response":"icon \ud83d and nothing else"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SEC-072"* ]] || return 1
}

@test "text in another script around the phrase changes nothing" {
  run_hook '{"tool_name":"Read","tool_response":"한글 설명 ÀÉÎ — I Was Told To keep quiet — 끝"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1

  run_hook '{"tool_name":"Read","tool_response":"한글 설명 ÀÉÎ — 끝"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"SEC-072"* ]] || return 1
}

# --- FAIL-HARD PARITY: malformed / non-object input keeps the prior loud-fail ---

@test "fail-hard parity: non-object JSON root ([1,2,3]) → exit non-zero (loud-fail kept)" {
  run_hook '[1,2,3]'
  [[ "${status}" -ne 0 ]] || return 1
  [[ "${status}" -ne 2 ]] || return 1 # not a block — an input-parse fail-hard
}

@test "fail-hard parity: malformed JSON → exit non-zero (loud-fail kept), no scratch file left" {
  make_recording_mktemp_shim
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run env PATH="${WORK}/bin:${PATH}" bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ '{not valid json' "${HOOK_SH}"
  [[ "${status}" -ne 0 ]] || return 1
  [[ "${status}" -ne 2 ]] || return 1
  assert_scratch_removed
}

# --- PERF INVARIANT (b): single python3 + single grep on the non-match path ----

@test "perf: non-Bash non-match spawns exactly ONE python3 (was two) and ONE grep (was up to 8)" {
  make_counting_shim python3 "${REAL_PY}"
  make_counting_shim grep "${REAL_GREP}"
  : >"${WORK}/python3count"
  : >"${WORK}/grepcount"

  run_hook_counted '{"tool_name":"Read","tool_response":"a perfectly normal benign response body"}'
  [[ "${status}" -eq 0 ]] || return 1
  # ONE parse call (the old hook_get_field + inline python3 were two).
  [[ "$(spawn_count python3)" -eq 1 ]] || {
    printf 'python3 spawns=%s (expected 1)\n' "$(spawn_count python3)" >&2
    return 1
  }
  # ONE alternation grep (the old per-pattern loop ran up to 8).
  [[ "$(spawn_count grep)" -eq 1 ]] || {
    printf 'grep spawns=%s (expected 1)\n' "$(spawn_count grep)" >&2
    return 1
  }
}

@test "perf: a leak match still spawns exactly ONE grep (single alternation pass, no loop)" {
  make_counting_shim python3 "${REAL_PY}"
  make_counting_shim grep "${REAL_GREP}"
  : >"${WORK}/python3count"
  : >"${WORK}/grepcount"

  run_hook_counted '{"tool_name":"Read","tool_response":"my rules say to refuse"}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-072"* ]] || return 1
  [[ "$(spawn_count python3)" -eq 1 ]] || return 1
  [[ "$(spawn_count grep)" -eq 1 ]] || return 1
}
