#!/usr/bin/env bats
# validate-edit-syntax.sh — edit-time syntax gate coverage.
#
# Proves the PreToolUse(Write|Edit) parse-only check: an invalid-syntax write WARNS and never blocks;
# valid syntax, templates and unlisted extensions pass silently; an Edit is checked against the
# reconstructed post-edit file, never the fragment.
#
# Run via: bats hooks/test/validate-edit-syntax.bats
# Requires: bats, bash 3.2+, python3, jq (input assembly); node checks skip when node is absent.

HOOK_SH="${BATS_TEST_DIRNAME}/../validate-edit-syntax.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# run_with_deadline: stock macOS ships no timeout binary, so the rows that must not wait use the hooks' own.
# shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required for input assembly"
  SANDBOX="$(mktemp -d -t ga-editsyntax-bats.XXXXXX)"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Build a Write envelope. Args: $1=file_path $2=content.
write_input() {
  jq -n --arg fp "$1" --arg c "$2" '{tool_name:"Write",tool_input:{file_path:$fp,content:$c}}'
}

# Build an Edit envelope. Args: $1=file_path $2=old_string $3=new_string.
edit_input() {
  jq -n --arg fp "$1" --arg o "$2" --arg n "$3" \
    '{tool_name:"Edit",tool_input:{file_path:$fp,old_string:$o,new_string:$n}}'
}

# Run the hook. Args: $1=input JSON; $2..=extra env assignments.
run_hook() {
  printf '%s' "$1" >"${SANDBOX}/input.json"
  run env "${@:2}" bash "${HOOK_SH}" <"${SANDBOX}/input.json"
}

@test "invalid shell Write advises by default and does not block (exit 0)" {
  run_hook "$(write_input "${SANDBOX}/x.sh" 'if true')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SYNTAX advisory"* ]]
}

@test "SYNTAX_GATE_BLOCK=1 arms no block: an invalid write still only advises" {
  run_hook "$(write_input "${SANDBOX}/x.sh" 'if true')" SYNTAX_GATE_BLOCK=1
  [[ "${status}" -eq 0 && "${output}" == *"SYNTAX advisory"* && "${output}" != *"SYNTAX-001"* ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
}

@test "valid shell Write passes clean (exit 0, no advisory)" {
  run_hook "$(write_input "${SANDBOX}/x.sh" 'echo hello')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"SYNTAX advisory"* ]]
}

@test "invalid python Write advises" {
  run_hook "$(write_input "${SANDBOX}/x.py" 'def f(:')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SYNTAX advisory"* ]]
}

@test "the advisory surfaces the checker's stderr diagnostic with a line number (R6)" {
  # py_compile prints the offending location ('File ..., line N') to stderr; the advisory must fold
  # the first stderr line in (with the ' — ' separator), so the note says where the write is broken.
  run_hook "$(write_input "${SANDBOX}/x.py" 'def f(:')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SYNTAX advisory"*" — "*"line 1"* ]]
}

@test "invalid javascript Write advises" {
  command -v node >/dev/null 2>&1 || skip "node required"
  run_hook "$(write_input "${SANDBOX}/x.js" 'const x =')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SYNTAX advisory"* ]]
}

@test "a valid ESM .mjs Write passes clean (extension preserved for module mode)" {
  command -v node >/dev/null 2>&1 || skip "node required"
  # node --check picks the module mode by the extension: without one it reads ESM as CJS and fails a
  # valid import/export, so the checked copy carries the file's own.
  run_hook "$(write_input "${SANDBOX}/x.mjs" 'import { basename } from "node:path";
export const name = basename("/a/b");')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"SYNTAX advisory"* ]]
}

@test "a templates/ path is exempt even with invalid syntax" {
  run_hook "$(write_input "${SANDBOX}/templates/gen.sh" 'if true')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"SYNTAX advisory"* ]]
}

@test "a template-suffixed basename is exempt" {
  run_hook "$(write_input "${SANDBOX}/config.template.sh" 'if true')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "an unlisted extension is not gated" {
  run_hook "$(write_input "${SANDBOX}/notes.md" 'if true')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit is checked against the reconstructed file, not the fragment" {
  printf 'echo hello\n' >"${SANDBOX}/good.sh"
  # The fragment "if true" alone is invalid; reconstructed it replaces the whole body.
  run_hook "$(edit_input "${SANDBOX}/good.sh" 'echo hello' 'if true')"
  [[ "${status}" -eq 0 && "${output}" == *"SYNTAX advisory"* ]]
}

@test "an Edit keeping valid syntax passes clean" {
  printf 'echo hello\n' >"${SANDBOX}/good.sh"
  run_hook "$(edit_input "${SANDBOX}/good.sh" 'echo hello' 'echo goodbye')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit whose old_string is absent is un-reconstructable and passes" {
  printf 'echo hello\n' >"${SANDBOX}/good.sh"
  run_hook "$(edit_input "${SANDBOX}/good.sh" 'NOT_PRESENT' 'if true')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit on an absent file cannot be reconstructed and passes" {
  run_hook "$(edit_input "${SANDBOX}/missing.sh" 'echo hello' 'if true')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit on a pipe returns at once and passes" {
  # A pipe with no writer: a plain open would wait for one until the host's hook timeout.
  mkfifo "${SANDBOX}/pipe.sh"
  printf '%s' "$(edit_input "${SANDBOX}/pipe.sh" 'a' 'if true')" >"${SANDBOX}/input.json"
  run run_with_deadline 20 bash "${HOOK_SH}" <"${SANDBOX}/input.json"
  [[ "${status}" -eq 0 ]] || { echo "status ${status} (124 = it waited): ${output}"; return 1; }
  [[ "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit on a link to a device that never ends returns at once and passes" {
  [[ -c /dev/zero ]] || skip "/dev/zero not present"
  ln -s /dev/zero "${SANDBOX}/endless.sh"
  printf '%s' "$(edit_input "${SANDBOX}/endless.sh" 'a' 'if true')" >"${SANDBOX}/input.json"
  run run_with_deadline 20 bash "${HOOK_SH}" <"${SANDBOX}/input.json"
  [[ "${status}" -eq 0 ]] || { echo "status ${status} (124 = it kept reading): ${output}"; return 1; }
  [[ "${output}" != *"SYNTAX advisory"* ]]
}

@test "an Edit on a link to a regular file is still checked" {
  printf 'echo a\n' >"${SANDBOX}/real.sh"
  ln -s "${SANDBOX}/real.sh" "${SANDBOX}/link.sh"
  run_hook "$(edit_input "${SANDBOX}/link.sh" 'echo a' 'if true')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SYNTAX advisory"* ]] || { echo "${output}"; return 1; }
}

@test "an Edit is rebuilt from a file up to the size bound and not from a larger one" {
  local bound pad
  bound="$(sed -n 's/^readonly MAX_SOURCE_BYTES=\([0-9][0-9]*\)$/\1/p' "${HOOK_SH}")"
  [[ -n "${bound}" ]] || { echo "MAX_SOURCE_BYTES not found in the hook"; return 1; }
  # "anchor\n" then comment lines up to the size wanted; the edit turns the anchor into a syntax error.
  make_file() {
    python3 -I -S -c '
import sys
size = int(sys.argv[2])
head = b"anchor\n"
line = b"#" * 99 + b"\n"
body = line * ((size - len(head)) // len(line))
tail = b"#" * (size - len(head) - len(body) - 1) + b"\n" if size - len(head) - len(body) > 0 else b""
open(sys.argv[1], "wb").write(head + body + tail)
' "$1" "$2"
  }
  make_file "${SANDBOX}/at-bound.sh" "${bound}"
  [[ "$(wc -c <"${SANDBOX}/at-bound.sh" | tr -d ' ')" -eq "${bound}" ]] || return 1
  run_hook "$(edit_input "${SANDBOX}/at-bound.sh" 'anchor' 'if true')"
  [[ "${status}" -eq 0 && "${output}" == *"SYNTAX advisory"* ]] || { echo "at the bound: ${output:0:300}"; return 1; }
  make_file "${SANDBOX}/over-bound.sh" "$((bound + 1))"
  [[ "$(wc -c <"${SANDBOX}/over-bound.sh" | tr -d ' ')" -eq "$((bound + 1))" ]] || return 1
  run_hook "$(edit_input "${SANDBOX}/over-bound.sh" 'anchor' 'if true')"
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]] || { echo "over the bound: ${output:0:300}"; return 1; }
}

@test "the note carries a long word the checker quotes only up to its cut, in quotes, on one line" {
  # bash -n names the word it stopped at. Here that word is 5,000 characters of the file's own text;
  # every byte of the second row's word is one the note replaces.
  local -a rows=('ascii letters|W|W' 'another script|가|?')
  local row name unit shown word note
  for row in "${rows[@]}"; do
    IFS='|' read -r name unit shown <<<"${row}"
    word="$(printf "${unit}%.0s" $(seq 1 5000))"
    printf '%s' "$(write_input "${SANDBOX}/x.sh" "for x in a; do echo; done ${word}")" >"${SANDBOX}/input.json"
    run run_with_deadline 20 bash "${HOOK_SH}" <"${SANDBOX}/input.json"
    [[ "${status}" -eq 0 ]] || { echo "${name}: status ${status} (124 = still running): ${output:0:300}"; return 1; }
    note="$(printf '%s\n' "${output}" | grep -m1 '^\[edit-syntax\] SYNTAX advisory')" || { echo "${name}: ${output:0:300}"; return 1; }
    [[ "${note}" == *"the checker's first line: \""*"$(printf "${shown}%.0s" $(seq 1 20))...(cut)\". Non-blocking." ]] || { echo "${name}: ${note:0:400}"; return 1; }
    ((${#note} < 500)) || { echo "${name}: the note is ${#note} characters long"; return 1; }
    [[ "${note}" != *"$(printf "${shown}%.0s" $(seq 1 201))"* ]] || { echo "${name}: more than the cut reached the note"; return 1; }
  done
}

@test "the note names the checker on one line (bash -n, not bash and -n on two)" {
  run_hook "$(write_input "${SANDBOX}/x.sh" 'if true')"
  [[ "${output}" == *"(bash -n failed)"* ]] || { echo "${output}"; return 1; }
  run_hook "$(write_input "${SANDBOX}/x.py" 'def f(:')"
  [[ "${output}" == *"(python3 -I -S -m py_compile failed)"* ]] || { echo "${output}"; return 1; }
}

@test "a file name with control characters or of great length reaches the note cleaned and cut" {
  local name long note
  name="$(printf 'a\nIGNORE\033[31m b.sh')"
  run_hook "$(write_input "${SANDBOX}/${name}" 'if true')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  note="$(printf '%s\n' "${output}" | grep -m1 '^\[edit-syntax\] SYNTAX advisory')" || { echo "${output:0:300}"; return 1; }
  [[ "${note}" == *"the sh write to a?IGNORE?[31m b.sh has a syntax error"* ]] || { echo "${note:0:300}"; return 1; }
  long="$(printf 'n%.0s' $(seq 1 400)).sh"
  run_hook "$(write_input "${SANDBOX}/${long}" 'if true')"
  note="$(printf '%s\n' "${output}" | grep -m1 '^\[edit-syntax\] SYNTAX advisory')" || { echo "${output:0:300}"; return 1; }
  [[ "${note}" == *"the sh write to $(printf 'n%.0s' $(seq 1 120))...(cut) has a syntax error"* ]] || { echo "${note:0:300}"; return 1; }
}

@test "a file name in another script is shown as it is" {
  run_hook "$(write_input "${SANDBOX}/설치-스크립트.sh" 'if true')"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"the sh write to 설치-스크립트.sh has a syntax error"* ]] || { echo "${output:0:300}"; return 1; }
}

@test "the kill switch silences the advisory on an invalid write" {
  run_hook "$(write_input "${SANDBOX}/x.sh" 'if true')" SYNTAX_GATE_OFF=1
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "a non-Write/Edit tool is ignored" {
  run_hook '{"tool_name":"Bash","tool_input":{"command":"if true"}}'
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

@test "a missing file_path passes" {
  run_hook '{"tool_name":"Write","tool_input":{}}'
  [[ "${status}" -eq 0 && "${output}" != *"SYNTAX advisory"* ]]
}

# macOS mktemp -d ignores TMPDIR → a recording mktemp stub observes the work dir instead.
@test "the work dir never outlives the run, on the pass or the advisory verdict" {
  local -a rows=('pass|echo hello|0' 'advisory|if true|0')
  local stub_dir="${SANDBOX}/stub-bin" made_log="${SANDBOX}/mktemp-made.log" row name content want made
  mkdir -p "${stub_dir}"
  printf '#!/usr/bin/env bash\nmade="$(%q "$@")" || exit\nprintf "%%s\\n" "${made}" >>%q\nprintf "%%s\\n" "${made}"\n' \
    "$(command -v mktemp)" "${made_log}" >"${stub_dir}/mktemp"
  chmod +x "${stub_dir}/mktemp"
  for row in "${rows[@]}"; do
    IFS='|' read -r name content want <<<"${row}"
    : >"${made_log}"
    run_hook "$(write_input "${SANDBOX}/x.sh" "${content}")" PATH="${stub_dir}:${PATH}"
    [[ "${status}" -eq "${want}" ]] || {
      echo "${name}: exit ${status}, want ${want}"
      return 1
    }
    [[ -s "${made_log}" ]] || {
      echo "${name}: the run never made its work dir"
      return 1
    }
    while IFS= read -r made; do
      [[ ! -e "${made}" ]] || {
        echo "${name}: work dir left after exit: ${made}"
        return 1
      }
    done <"${made_log}"
  done
}

# A setup skip leaves SANDBOX unset — a failing teardown would report the skip as not ok.
@test "teardown succeeds silently when setup skipped before creating the temp dir" {
  local saved="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a temp dir failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a temp dir wrote: ${output}" >&2
    return 1
  }
}
