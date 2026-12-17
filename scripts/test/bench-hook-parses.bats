#!/usr/bin/env bats
# bench-hook-parses.bats — pins how scripts/bench-hook-parses.sh picks the hooks it measures: it reads
# the binding rows of lib/ga-env.sh as data (hooks/lib/hook-dispatch.sh hook_dispatch_select) and runs
# no line of that file as code.
#
# Each test builds a small tree (the bench, the two libs it sources, a bindings file and stub hooks)
# under the test's temp dir and runs the bench from there.

bats_require_minimum_version 1.5.0

REPO_ROOT="$(cd -P -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

setup() {
  TREE="${BATS_TEST_TMPDIR}/tree"
  mkdir -p "${TREE}/scripts/lib" "${TREE}/hooks/lib" "${TREE}/lib"
  cp "${REPO_ROOT}/scripts/bench-hook-parses.sh" "${TREE}/scripts/"
  cp "${REPO_ROOT}/scripts/lib/path-guard.sh" "${TREE}/scripts/lib/"
  cp "${REPO_ROOT}/hooks/lib/hook-dispatch.sh" "${TREE}/hooks/lib/"
  local hook
  for hook in on-bash.sh on-edit.sh on-any.sh; do
    printf '#!/usr/bin/env bash\nexit 0\n' >"${TREE}/hooks/${hook}"
  done
}

# Writes the bindings file: the fixed rows, then every argument as one more line inside the array.
write_bindings() {
  {
    printf '  EXPECTED_HOOK_BINDINGS=(\n'
    printf '    "PreToolUse\ton-bash.sh\tBash"\n'
    printf '    "PreToolUse\ton-edit.sh\tEdit|Write"\n'
    printf '    "PostToolUse\ton-any.sh\t"\n'
    printf '    "PostToolUse\ton-any.sh\tBash"\n'
    printf '    "Stop\ton-bash.sh\t"\n'
    printf '%s\n' "$@"
    printf '  )\n'
  } >"${TREE}/lib/ga-env.sh"
}

# The "TOOL EVENT HOOK" columns of the per-hook rows of the bench's table.
hook_rows() {
  awk '$2 == "PreToolUse" || $2 == "PostToolUse" { print $1, $2, $3 }' <<<"${output}"
}

@test "a line of code inside the bindings block is read as data, never run" {
  # shellcheck disable=SC2016  # the line is written to the bindings file as text
  write_bindings '    $(: >"${BENCH_PROBE}")'
  BENCH_PROBE="${BATS_TEST_TMPDIR}/probe" run bash "${TREE}/scripts/bench-hook-parses.sh" --runs 1 Bash
  [ "${status}" -eq 0 ] || { echo "bench exited ${status}: ${output}"; false; }
  [ ! -e "${BATS_TEST_TMPDIR}/probe" ] || { echo "the bench ran a line of the bindings file"; false; }
  [[ "${output}" == *"on-bash.sh"* ]] || { echo "the bound hook is missing from the table: ${output}"; false; }
}

@test "the measured hooks are the ones the dispatcher picks for the tool, each once" {
  write_bindings
  run bash "${TREE}/scripts/bench-hook-parses.sh" --runs 1 Bash Edit
  [ "${status}" -eq 0 ] || { echo "bench exited ${status}: ${output}"; false; }
  local want
  want=$'Bash PreToolUse on-bash.sh\nBash PostToolUse on-any.sh\nEdit PreToolUse on-edit.sh\nEdit PostToolUse on-any.sh'
  [ "$(hook_rows)" = "${want}" ] || { echo "rows: $(hook_rows)"; false; }
}

@test "a bindings file with no rows stops the bench with an error" {
  printf '# nothing bound\n' >"${TREE}/lib/ga-env.sh"
  run bash "${TREE}/scripts/bench-hook-parses.sh" --runs 1 Bash
  [ "${status}" -eq 1 ] || { echo "bench exited ${status}: ${output}"; false; }
  [[ "${output}" == *"no binding rows read"* ]]
}
