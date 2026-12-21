#!/usr/bin/env bats
# workflow-gate-helper-size.bats — the workflow gate's verdict helper runs whatever the size of its
# own program text. Linux refuses to start a program one of whose arguments is longer than 128 KiB
# (macOS has no such limit per argument), so a helper handed over as `python3 -c TEXT` stops
# starting on Linux the day its text passes that size, and the gate then evaluates nothing. Its rows
# run a copy of the gate whose helper is padded well past the limit.
# Both helpers also run under the oldest Python the hooks support, where one of that version is here.
#
# Every assertion is written `[[ ... ]] || return 1`: a bare mid-body `[[ ]]` does not fail a row on
# macOS bash 3.2 (see the sibling suites).

HOOKS_DIR="${BATS_TEST_DIRNAME}/.."
readonly ONE_ARGUMENT_LIMIT=131072

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  COPY_DIR="${BATS_TEST_TMPDIR}/hooks"
  mkdir -p "${COPY_DIR}"
  cp -R "${HOOKS_DIR}/lib" "${COPY_DIR}/lib"
  cp "${HOOKS_DIR}/hook-utils.sh" "${COPY_DIR}/hook-utils.sh"
  TRACE_LOG="${BATS_TEST_TMPDIR}/workflow-gate-fired.log"
  export WORKFLOW_GATE_MONITOR_URL="http://127.0.0.1:9/api/clauded-docs"
}

# write_padded_gate BYTES — the gate, with BYTES of comment lines put right after the first line of
# its verdict helper, one of them with a lone apostrophe (bash 3.2 must not read the text as shell
# quotes). Prints the size of the helper text that results.
write_padded_gate() {
  # shellcheck disable=SC2016  # Python text; the dollar sign is part of the line it looks for
  python3 -I -S -c '
import sys
source, out, extra = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(source, encoding="utf-8").read()
opener = "verdict_py <<\x27PY\x27 || true # EOF before a NUL is the normal end of a heredoc\n"
start = text.index(opener) + len(opener)
end = text.index("\nPY\n", start)
first_line_end = text.index("\n", start) + 1
line = "# " + "padding " * 12 + "\n"
padding = "# the helper\x27s padding\n" + line * (extra // len(line) + 1)
padded = text[:first_line_end] + padding + text[first_line_end:]
open(out, "w", encoding="utf-8").write(padded)
print(end - start + len(padding))
' "${HOOKS_DIR}/enforce-workflow-verify-stage.sh" "${COPY_DIR}/enforce-workflow-verify-stage.sh" "$1"
  chmod +x "${COPY_DIR}/enforce-workflow-verify-stage.sh"
}

# use_oldest_python — put the system python3 first on PATH, or skip when it is not a 3.9.
use_oldest_python() {
  /usr/bin/python3 -I -S -c 'import sys; sys.exit(sys.version_info[:2] != (3, 9))' 2>/dev/null \
    || skip "/usr/bin/python3 is not Python 3.9 here"
  mkdir -p "${BATS_TEST_TMPDIR}/bin"
  ln -s /usr/bin/python3 "${BATS_TEST_TMPDIR}/bin/python3"
  export PATH="${BATS_TEST_TMPDIR}/bin:${PATH}"
}

# run_gate SCRIPT — the copied gate on a Workflow envelope wrapping SCRIPT.
run_gate() {
  jq -n --arg s "$1" '{tool_name:"Workflow",tool_input:{script:$s}}' >"${BATS_TEST_TMPDIR}/payload.json"
  # shellcheck disable=SC2016  # the child shell expands its own positional parameters
  run env WORKFLOW_GATE_FIRED_LOG="${TRACE_LOG}" \
    bash -c '"$1" <"$2" 2>&1' _ "${COPY_DIR}/enforce-workflow-verify-stage.sh" "${BATS_TEST_TMPDIR}/payload.json"
}

last_verdict() {
  awk -F'\t' 'END { for (i = 1; i <= NF; i++) if (index($i, "verdict=") == 1) { print substr($i, 9); exit } }' "${TRACE_LOG}"
}

@test "a verdict helper twice the size one argument may be still evaluates the script" {
  local size
  size="$(write_padded_gate 200000)"
  [[ "${size}" -gt $((ONE_ARGUMENT_LIMIT * 2)) ]] || { echo "the padded helper is only ${size} bytes" >&2; return 1; }

  run_gate "const x = 1;"
  [[ "${status}" -eq 0 ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || { echo "the helper did not run: ${output:0:300}" >&2; return 1; }
  [[ "$(last_verdict)" == "pass" ]] || { echo "traced as $(last_verdict)" >&2; return 1; }
}

@test "the padded copy still warns where the gate warns, so the pass above is a verdict" {
  write_padded_gate 200000 >/dev/null
  run_gate "agent('glass-atrium-dev-nestjs', { goal: 'implement the endpoint' })"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || { echo "the helper did not run: ${output:0:300}" >&2; return 1; }
  [[ "${output}" == *"WARNING"* ]] || { echo "no warning for a DEV spawn with nothing declared: ${output:0:300}" >&2; return 1; }
  [[ "$(last_verdict)" != "pass" ]] || { echo "traced as pass" >&2; return 1; }
}

@test "under Python 3.9 both helpers run: the verdict warns and the spawn-model scan names its spawn" {
  export WORKFLOW_GATE_REGISTRY_FILE="${BATS_TEST_TMPDIR}/agent-registry.json"
  export WORKFLOW_GATE_AGENTS_DIR="${BATS_TEST_TMPDIR}/agents"
  mkdir -p "${WORKFLOW_GATE_AGENTS_DIR}"
  printf '%s\n' '{"agents": {"glass-atrium-qa-code-reviewer": {"phase": "review"}}}' >"${WORKFLOW_GATE_REGISTRY_FILE}"
  printf -- '---\nmodel: tier-heavy\n---\n' >"${WORKFLOW_GATE_AGENTS_DIR}/glass-atrium-qa-code-reviewer.md"
  use_oldest_python
  write_padded_gate 1000 >/dev/null
  run_gate "agent('glass-atrium-qa-code-reviewer', { goal: 'judge', model: 'tier-light' })
agent('glass-atrium-dev-nestjs', { goal: 'implement the endpoint' })"
  [[ "${status}" -eq 0 && "${output}" != *"WFG-VERDICT-FAILOPEN"* ]] || { echo "status ${status}: ${output:0:300}" >&2; return 1; }
  [[ "$(last_verdict)" != "pass" && "$(last_verdict)" != "unevaluated" ]] || { echo "traced as $(last_verdict)" >&2; return 1; }
  [[ "${output}" == *"ADVISORY (spawn model"*"with model 'tier-light'"* ]] || { echo "the scan named no spawn: ${output:0:600}" >&2; return 1; }
}
