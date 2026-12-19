#!/usr/bin/env bats
# hooks/hook-utils.sh — hook_get_input_fields (one parse for top-level AND tool_input fields).
#
# Pins two contracts:
#   * PARITY: each field is byte-identical to the separate hook_get_field / hook_get_tool_input call
#     it replaces — present, absent, number, null, special characters, embedded and trailing
#     newlines, NUL, non-dict tool_input, malformed JSON, non-object root, python3 absent/failing.
#   * PERF INVARIANT: one python3 start for any number of fields.
# Plus the payload read in validate-scope-drift.sh: one jq call whose three fields match the three
# separate `jq -r '.x // ""'` calls it replaced.
#
# Run via: bats hooks/test/hook-utils-input-fields.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_LIB="${GA}/hooks/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_LIB}" ]] || skip "hook-utils.sh not found: ${REAL_LIB}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  WORK="$(mktemp -d -t hook-utils-input-fields.XXXXXX)"
  REAL_PY="$(command -v python3)"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Every field of $1 read both ways; prints "same" or the first difference.
# Fields: tool_name, session_id, missing, num, nul (top level) and tool_input.{command,file_path,
# missing,n,trail,special}.
compare_all() {
  local input="$1"
  # shellcheck source=../hook-utils.sh
  source "${REAL_LIB}"
  local -a top=(tool_name session_id missing num nul)
  local -a ti=(command file_path missing n trail special)
  local -a want=() got=()
  local k v
  for k in "${top[@]}"; do want+=("$(hook_get_field "${input}" "${k}")"); done
  for k in "${ti[@]}"; do want+=("$(hook_get_tool_input "${input}" "${k}")"); done
  local -a names=("${top[@]}")
  for k in "${ti[@]}"; do names+=("tool_input.${k}"); done
  while IFS= read -r -d '' v; do got+=("${v}"); done < <(hook_get_input_fields "${input}" "${names[@]}")
  [[ "${#got[@]}" -eq "${#want[@]}" ]] || { echo "count ${#got[@]} != ${#want[@]}"; return 0; }
  local i
  for i in "${!want[@]}"; do
    [[ "${got[i]}" == "${want[i]}" ]] || { printf 'diff %s: [%q] vs [%q]\n' "${names[i]}" "${got[i]}" "${want[i]}"; return 0; }
  done
  echo same
}

@test "parity: full payload with every field kind" {
  local j='{"tool_name":"Bash","session_id":"s-1","num":5,"nul":null,"tool_input":{"command":"ls -la\nwc","file_path":"/a b/cé.md","n":7,"trail":"keep\n\n","special":"  q\"x\\y  "}}'
  run compare_all "${j}"
  [[ "${output}" == "same" ]]
}

@test "parity: tool_input not a dict reads empty for every tool_input field" {
  run compare_all '{"tool_name":"Write","tool_input":"just a string","session_id":"s"}'
  [[ "${output}" == "same" ]] || return 1
  run compare_all '{"tool_name":"Write","tool_input":[1,2]}'
  [[ "${output}" == "same" ]]
}

@test "parity: NUL inside a value is dropped like the \$() capture drops it" {
  run --separate-stderr compare_all '{"tool_name":"Bash","tool_input":{"command":"a\u0000b"}}'
  [[ "${output}" == "same" ]]
}

@test "a lone surrogate in tool_input.command keeps its backslash form, never an empty value" {
  # shellcheck source=../hook-utils.sh
  source "${REAL_LIB}"
  local j='{"tool_name":"Bash","tool_input":{"command":"cat \ud800 /x"}}' tool cmd
  { IFS= read -r -d '' tool; IFS= read -r -d '' cmd; } \
    < <(hook_get_input_fields "${j}" tool_name tool_input.command)
  [[ "${tool}" == "Bash" ]] || return 1
  # An empty command is what a pattern gate reads as allow.
  [[ "${cmd}" == 'cat \ud800 /x' ]] || {
    printf 'command read as [%q]\n' "${cmd}" >&2
    return 1
  }
  run compare_all "${j}"
  [[ "${output}" == "same" ]]
}

@test "parity: malformed JSON and a non-object root read empty" {
  run compare_all 'not json'
  [[ "${output}" == "same" ]] || return 1
  run compare_all '[1,2,3]'
  [[ "${output}" == "same" ]] || return 1
  run compare_all ''
  [[ "${output}" == "same" ]]
}

@test "fail-open: python3 absent or failing yields one empty field per name" {
  mkdir -p "${WORK}/failpy"
  printf '#!/usr/bin/env bash\nexit 1\n' >"${WORK}/failpy/python3"
  chmod +x "${WORK}/failpy/python3"
  # shellcheck source=../hook-utils.sh
  source "${REAL_LIB}"
  local out
  out="$(PATH="${WORK}/failpy:/usr/bin:/bin" hook_get_input_fields '{"tool_name":"Bash"}' tool_name tool_input.command session_id | od -An -c | tr -d ' \n')"
  [[ "${out}" == '\0\0\0' ]]
}

@test "perf: one python3 start for many fields" {
  mkdir -p "${WORK}/bin"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf x >>%q\n' "${WORK}/pycount"
    printf 'exec %q "$@"\n' "${REAL_PY}"
  } >"${WORK}/bin/python3"
  chmod +x "${WORK}/bin/python3"
  # shellcheck source=../hook-utils.sh
  source "${REAL_LIB}"
  PATH="${WORK}/bin:${PATH}" hook_get_input_fields '{"tool_name":"Bash","tool_input":{"command":"x"}}' \
    tool_name tool_input.command session_id tool_input.file_path >/dev/null
  [[ "$(wc -c <"${WORK}/pycount" | tr -d ' ')" == "1" ]]
}

# The jq program validate-scope-drift.sh uses, read out of the hook so the test follows the hook.
scope_drift_fields() {
  local input="$1" prog
  prog="$(awk "/jq -j '\$/{f=1;next} f&&/' 2>\\/dev\\/null/{sub(/' 2>\\/dev\\/null.*/,\"\");print;exit} f{print}" \
    "${GA}/hooks/validate-scope-drift.sh")"
  local a='' b='' c=''
  { IFS= read -r -d '' a; IFS= read -r -d '' b; IFS= read -r -d '' c; } < <(echo "${input}" | jq -j "${prog}" 2>/dev/null || true)
  printf '%s|%s|%s' "${a}" "${b}" "${c}"
}

@test "validate-scope-drift: one jq read matches the three separate reads" {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  local j a b c
  for j in '{"tool_input":{"file_path":"/x y\n\n"},"agent_id":"ag","session_id":"se"}' \
    '{"tool_input":"str","agent_id":5,"session_id":null}' '{"agent_id":false}' 'not json' '[1]' \
    '{"tool_input":{"file_path":"a\u0000b"},"session_id":"é"}'; do
    a="$(echo "${j}" | jq -r '.tool_input.file_path // ""' 2>/dev/null)" || true
    b="$(echo "${j}" | jq -r '.agent_id // ""' 2>/dev/null || true)"
    c="$(echo "${j}" | jq -r '.session_id // ""' 2>/dev/null || true)"
    [[ "$(scope_drift_fields "${j}")" == "${a}|${b}|${c}" ]] || { echo "differs for ${j}"; return 1; }
  done
}
