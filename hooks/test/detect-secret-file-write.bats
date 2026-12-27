#!/usr/bin/env bats
# detect-secret-file-write.sh — envelope-driven smoke (plan clauded-docs/284 T5).
#
# PostToolUse(Bash) credential-content TRIPWIRE — the one security-six hook with
# NO block channel: PostToolUse runs AFTER the write, so the hook ALWAYS exits 0
# and the violating outcome is the SEC-017 stderr ALERT (path + pattern-type
# label, NEVER the value), not an exit-2 block. The plan AC's "blocking outcome"
# therefore realizes here as the deny-decision ALERT emission; the benign AC is
# silence within the same always-0 exit contract.
#
# Run via: bats hooks/test/detect-secret-file-write.bats
# Requires: bats (brew install bats-core), bash 3.2+, python3 (hook input parsing).
#
# Hermetic strategy: the content scan reads only files named on the command
# string — every path points into a mktemp sandbox pre-seeded to simulate the
# post-write state. The credential fixture is SYNTHETIC and RUNTIME-ASSEMBLED
# so no secret-shaped literal sits in this file (it would trip the PreToolUse
# secret gate on the test file's own write).

HOOK_SH="${BATS_TEST_DIRNAME}/../detect-secret-file-write.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  SANDBOX="$(mktemp -d -t ga-secdetect-bats.XXXXXX)"
  AWS_FIXTURE="AKIA""ABCDEFGHIJKLMNOP"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Run the hook with an envelope on stdin. Args: $1=input JSON.
run_hook() {
  run bash "${HOOK_SH}" <<<"${1}"
}

@test "violating: credential content behind a .env write channel → SEC-017 alert, exit 0" {
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/leak.env\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-017"* ]] || return 1
  # SECURITY invariant: the alert names path + pattern TYPE only — never the value.
  [[ "${output}" != *"${AWS_FIXTURE}"* ]] || return 1
}

# ~160 KiB of JSON-escaped lines → a multi-write writer, which races a reader that stops at a line-1
# match at any size; a writer left with a write dies of SIGPIPE, which pipefail reports as "no match".
pipe_overflow_padding() {
  seq -f 'padding line %05g of an ordinary build log' 1 4000 | awk '{ printf "%s\\n", $0 }'
}

@test "violating: a .env write on line 1 of a command larger than the pipe buffer still raises the credential-content alert" {
  local padding
  padding="$(pipe_overflow_padding)"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/leak.env\\n${padding}\"}}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SEC-017"* ]] || { echo "${output}"; return 1; }
}

@test "benign content: credential-free .env write → silent, exit 0" {
  printf 'FOO=bar\n' >"${SANDBOX}/clean.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/clean.env\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

# Run the hook on command $1 as a call made in ${SANDBOX}/proj, by a process standing in ${SANDBOX}/idle
# with ${SANDBOX}/home as its home folder.
run_hook_in_proj() {
  local envelope
  mkdir -p "${SANDBOX}/idle" "${SANDBOX}/home" "${SANDBOX}/other" "${SANDBOX}/proj/app/conf" "${SANDBOX}/proj/docs" \
    "${SANDBOX}/proj/pkg/"{1..40}
  envelope="$(python3 -Ic 'import json, sys
print(json.dumps({"tool_name": "Bash", "cwd": sys.argv[1], "tool_input": {"command": sys.stdin.read()}}))' \
    "${SANDBOX}/proj" <<<"${1}")"
  # shellcheck disable=SC2016  # the inner shell expands its own arguments
  run env HOME="${SANDBOX}/home" bash -c 'cd -- "$1" && exec bash "$2"' _ "${SANDBOX}/idle" "${HOOK_SH}" <<<"${envelope}"
}

# Row: name # written file, below the sandbox # command that writes it.
set_spelling_rows() {
  local proj="${SANDBOX}/proj" other="${SANDBOX}/other"
  SPELLING_ROWS=(
    "redirect glued to the path#proj/leak.env#echo x >${proj}/leak.env"
    "append glued to the word before it#proj/leak.env#echo x>>${proj}/leak.env"
    "error-stream redirect#proj/leak.env#make 2>${proj}/leak.env"
    "clobbering redirect#proj/leak.env#echo x >|${proj}/leak.env"
    "quoted path#proj/leak.env#echo x > \"${proj}/leak.env\""
    "quoted path glued to its redirect#proj/leak.env#echo x >'${proj}/leak.env'"
    "first of two writes with no space between them#proj/leak.env#:>${proj}/leak.env;:>${proj}/none.env"
    "output operand#proj/leak.env#echo x | dd of=${proj}/leak.env"
    "inline open call#proj/leak.env#python3 -c \"open('${proj}/leak.env','w').write(k)\""
    "tilde#home/leak.env#cp x ~/leak.env"
    "tilde glued to its redirect#home/leak.env#echo x >~/leak.env"
    "file in the payload folder#proj/leak.env#echo x > leak.env"
    "file below the payload folder#proj/app/leak.env#echo x > ./app/leak.env"
    "after a cd to an absolute folder#other/leak.env#cd ${other} && echo x > leak.env"
    "after a cd to a relative folder#proj/app/leak.env#cd app && echo x > leak.env"
    "after a cd to a sibling folder#other/leak.env#cd ../other; echo x > leak.env"
    "after a cd to the home folder#home/leak.env#cd ~ && echo x > leak.env"
    "after a cd with a flag and a quoted folder#other/leak.env#cd -P \"${other}\"&&echo x >leak.env"
    "after a cd on an earlier line#other/leak.env#cd ${other}"$'\n'"echo x > leak.env"
    "after two cd steps#proj/app/conf/leak.env#cd app && cd conf && echo x > leak.env"
    "after a cd that a closed subshell took back#proj/docs/leak.env#(cd app && ls); (cd docs && echo x > leak.env)"
    "back in an earlier folder after two closed subshells#proj/app/leak.env#cd app; (cd conf && ls); (cd ../docs && ls); echo x > leak.env"
    "after a cd to the last of forty folders#proj/pkg/40/leak.env#cd pkg; cd 1; $(printf 'cd ../%d; ' {2..40})echo x > leak.env"
    "back in the payload folder after forty subshells#proj/leak.env#$(printf '(cd pkg/%d && ls); ' {1..40})echo x > leak.env"
    "after a cd in a nested shell#other/leak.env#bash -c \"cd ${other} && echo x > leak.env\""
  )
}

@test "violating: credential content raises the alert under every spelling of the written file's path" {
  local row name file command
  set_spelling_rows
  for row in "${SPELLING_ROWS[@]}"; do
    IFS='#' read -r -d '' name file command <<<"${row}" || true
    mkdir -p "$(dirname "${SANDBOX}/${file}")"
    printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/${file}"
    run_hook_in_proj "${command}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* && "${output}" != *"${AWS_FIXTURE}"* ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
    mv -- "${SANDBOX}/${file}" "${SANDBOX}/found"
  done
}

@test "benign content: a harmless file stays silent under every spelling of its path" {
  local row name file command
  set_spelling_rows
  for row in "${SPELLING_ROWS[@]}"; do
    IFS='#' read -r -d '' name file command <<<"${row}" || true
    mkdir -p "$(dirname "${SANDBOX}/${file}")"
    printf 'FOO=bar\n' >"${SANDBOX}/${file}"
    run_hook_in_proj "${command}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "benign content: a folder the command enters only after its write is not searched for the written name" {
  mkdir -p "${SANDBOX}/proj" "${SANDBOX}/other"
  printf 'FOO=bar\n' >"${SANDBOX}/proj/leak.env"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/other/leak.env"
  run_hook_in_proj "echo x > leak.env && cd ${SANDBOX}/other"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "violating: a file the command names in two spellings raises one alert" {
  local alerts
  mkdir -p "${SANDBOX}/proj"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/leak.env"
  run_hook_in_proj "echo x > ./leak.env; echo y >>${SANDBOX}/proj/leak.env"
  alerts="$(grep -c '"error_code":"SEC-017"' <<<"${output}" || true)"
  [[ "${status}" -eq 0 && "${alerts}" -eq 1 ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "scope gate: read-only mention of a credential-bearing .env → silent, exit 0" {
  # No WRITE channel on the command → stage-1 gate exits before any content scan,
  # even though the named file DOES contain a credential pattern.
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cat ${SANDBOX}/leak.env\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

@test "trigger gate: non-Bash tool envelope → silent, exit 0" {
  run_hook '{"tool_name":"Write","tool_input":{"file_path":"/tmp/x.env","content":"irrelevant"}}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

# A setup skip leaves SANDBOX unset — a failing teardown would report the skip as not ok.
@test "teardown succeeds silently when setup skipped before creating the sandbox" {
  local sandbox="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${sandbox}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a sandbox failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a sandbox wrote: ${output}" >&2
    return 1
  }
}
