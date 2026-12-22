#!/usr/bin/env bats
# workflow-gate-helper-size.bats — the workflow gate's verdict helper runs whatever the size of its
# own program text. Linux refuses to start a program one of whose arguments is longer than 128 KiB
# (macOS has no such limit per argument), so a helper handed over as `python3 -c TEXT` stops
# starting on Linux the day its text passes that size, and the gate then evaluates nothing. The row
# runs a copy of the gate whose helper is padded well past the limit.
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
# its verdict helper. Prints the size of the helper text that results.
write_padded_gate() {
  # shellcheck disable=SC2016  # Python text; the dollar sign is part of the line it looks for
  python3 -I -S -c '
import sys
source, out, extra = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(source, encoding="utf-8").read()
opener = "print_verdict_program() {\n  cat <<\x27PY\x27\n"
start = text.index(opener) + len(opener)
end = text.index("\nPY\n", start)
first_line_end = text.index("\n", start) + 1
line = "# " + "padding " * 12 + "\n"
padded = text[:first_line_end] + line * (extra // len(line) + 1) + text[first_line_end:]
open(out, "w", encoding="utf-8").write(padded)
print(end - start + len(line) * (extra // len(line) + 1))
' "${HOOKS_DIR}/enforce-workflow-verify-stage.sh" "${COPY_DIR}/enforce-workflow-verify-stage.sh" "$1"
  chmod +x "${COPY_DIR}/enforce-workflow-verify-stage.sh"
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
