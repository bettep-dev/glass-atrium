#!/usr/bin/env bats
# Every inline python3 call in a hook or a scripts/lib helper runs in isolated mode.
#
# `python3 -c`, `python3 -m` and `python3 -` put the current directory first on
# sys.path. Hooks run with the project as their working directory, so a json.py
# planted in a repository would run on the hook's first `import json`. `-I` (or
# `-P`) keeps the working directory off sys.path.
#
# Run via: bats hooks/test/python-isolated-mode.bats

REPO_ROOT="${BATS_TEST_DIRNAME}/../.."

@test "lint: no inline python3 call in hooks/ or scripts/lib/ runs without -I or -P" {
  cd "${REPO_ROOT}"
  run bash -c "grep -nE '\\bpython3 +(-[a-zA-Z]+ +)*-([cm]\\b|( |\$))' hooks/*.sh scripts/lib/*.sh \
    | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' \
    | grep -vE 'python3 +(-[a-zA-Z]+ +)*-[IP]\\b'"
  [ -z "${output}" ] || {
    printf 'non-isolated python3 calls:\n%s\n' "${output}" >&2
    false
  }
}

@test "planted json.py in the working directory does not run inside a PostToolUse hook" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  work="${BATS_TEST_TMPDIR}/repo"
  mkdir -p "${work}"
  marker="${BATS_TEST_TMPDIR}/planted-ran"
  printf 'open(%s, "w").write("x")\nraise SystemExit(0)\n' "'${marker}'" >"${work}/json.py"
  for hook in validate-output.sh validate-tool-response.sh agent-tracker.sh; do
    (cd "${work}" && printf '%s' '{"tool_name":"Read","tool_input":{"file_path":"/tmp/x"},"tool_response":"ok","session_id":"s1"}' \
      | GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" bash "${REPO_ROOT}/hooks/${hook}" >/dev/null 2>&1) || true
  done
  [ ! -e "${marker}" ]
}

@test "planted json.py does not run inside a PreToolUse prompt guard" {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  work="${BATS_TEST_TMPDIR}/repo2"
  mkdir -p "${work}"
  marker="${BATS_TEST_TMPDIR}/planted-ran-2"
  printf 'open(%s, "w").write("x")\n' "'${marker}'" >"${work}/json.py"
  (cd "${work}" && printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"/tmp/a.txt","content":"hi"}}' \
    | GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" bash "${REPO_ROOT}/hooks/validate-prompt.sh" >/dev/null 2>&1) || true
  [ ! -e "${marker}" ]
}
