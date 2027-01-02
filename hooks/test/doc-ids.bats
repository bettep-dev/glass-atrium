#!/usr/bin/env bats
# doc-ids.bats — which spellings of a monitor document count (hooks/lib/doc-ids.sh), and that both spawn gates read
# those numbers and no others, in the order named.
#
# Hermetic: HOME and the data root point into BATS_TEST_TMPDIR, and the monitor is a `curl` PATH shim that notes the
# number each read asks for. It serves every document as a reporter's, the one answer that lets a gate's walk go on.
# shellcheck disable=SC2154,SC2312  # bats assigns BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output · fixed fixtures

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# The hooks under test: this tree's, or another copy's.
HOOKS_DIR="${DOC_IDS_HOOKS_DIR:-${GA}/hooks}"
SIZE_EST='[SIZE-EST] bundles=1 tool_uses~=10 — small.'
SCOPE_DECL='[SCOPE] files=hooks/a.sh · deliverable=bug-fix · out=none'

# <name> \x1f <text> \x1f <numbers, in the order read>
ROWS=(
  $'one in prose\x1fWork on clauded-docs/101.\x1f101'
  $'two, in the order named\x1fBuild clauded-docs/205, see clauded-docs/101\x1f205 101'
  $'one named again\x1fclauded-docs/101, clauded-docs/205, clauded-docs/101\x1f101 205'
  $'on several lines\x1f- plan: clauded-docs/205\n- notes: clauded-docs/101\x1f205 101'
  $'inside an address\x1fGET http://127.0.0.1:16145/api/clauded-docs/101/html?x=7\x1f101'
  $'joined to letters on both sides\x1fxclauded-docs/101a\x1f101'
  $'with leading zeros\x1fclauded-docs/0101\x1f0101'
  $'no spelling that counts\x1fclauded-docs/ 11, clauded-docs/<12>, Clauded-Docs/13, clauded docs/14, clauded-docs-15, clauded-docs\\/16, document 17\x1f'
)

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  READS="${BATS_TEST_TMPDIR}/reads"
  mkdir -p "${BATS_TEST_TMPDIR}/bin" "${BATS_TEST_TMPDIR}/home" "${BATS_TEST_TMPDIR}/data"
  cat >"${BATS_TEST_TMPDIR}/bin/curl" <<'SH'
#!/usr/bin/env bash
address="${!#}"
printf '%s\n' "${address##*/}" >>"${READS_FILE}"
printf '{"author":"glass-atrium-intel-reporter","doc_status":"doc_review","supersedes_id":null}'
SH
  chmod +x "${BATS_TEST_TMPDIR}/bin/curl"
}

# <hook> [argument]... → runs the hook of HOOKS_DIR on stdin, in the sandbox
run_sandboxed() {
  local hook="$1" url="http://127.0.0.1:1/api/clauded-docs"
  shift
  env PATH="${BATS_TEST_TMPDIR}/bin:${PATH}" HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}" \
    READS_FILE="${READS}" VGATE_MONITOR_URL="${url}" WORKFLOW_GATE_MONITOR_URL="${url}" \
    bash "${HOOKS_DIR}/${hook}" "$@"
}

# <text> → the spawn gate on a DEV spawn whose task is the text
run_spawn_gate() {
  jq -nc --arg p "$1"$'\n'"${SIZE_EST}"$'\n'"${SCOPE_DECL}" \
    '{tool_name: "Agent", session_id: "s1", tool_input: {subagent_type: "glass-atrium-dev-shell", prompt: $p}}' \
    | run_sandboxed enforce-verification-gate.sh 2>&1
}

# <text> → a DEV workflow script that carries the text, with no reviewer: one warning
get_script() {
  printf '/* %s */\nlog("%s");\nlog("%s");\nagent("glass-atrium-dev-shell",{goal:"implement"});\n' \
    "$1" "${SIZE_EST}" "${SCOPE_DECL}"
}

# <text> → the workflow gate on that script
run_workflow_gate() {
  get_script "$1" | jq -Rsc '{tool_name: "Workflow", tool_input: {script: .}}' \
    | run_sandboxed enforce-workflow-verify-stage.sh 2>&1
}

# <text> → the workflow gate's offline preview of that script
run_lint() {
  get_script "$1" | run_sandboxed enforce-workflow-verify-stage.sh --lint 2>&1
}

@test "the reader gives the numbers of the one spelling that counts, in the order named, each once" {
  local row name text numbers got
  # shellcheck source-path=SCRIPTDIR source=../lib/doc-ids.sh
  source "${HOOKS_DIR}/lib/doc-ids.sh"
  for row in "${ROWS[@]}" $'an empty text\x1f\x1f'; do
    IFS=$'\x1f' read -r -d '' name text numbers <<<"${row}" || true
    got="$(get_doc_ids "${text}")" || {
      echo "${name}: status $?"
      return 1
    }
    [[ "${got//$'\n'/ }" == "${numbers%$'\n'}" ]] || {
      echo "${name}: read '${got}'"
      return 1
    }
  done
}

@test "each spawn gate reads the same numbers from the same text" {
  local gate row name text numbers got
  for gate in run_spawn_gate run_workflow_gate; do
    for row in "${ROWS[@]}"; do
      IFS=$'\x1f' read -r -d '' name text numbers <<<"${row}" || true
      : >"${READS}"
      run "${gate}" "${text}"
      got="$(<"${READS}")"
      [[ "${status}" -eq 0 && "${got//$'\n'/ }" == "${numbers%$'\n'}" ]] || {
        echo "${gate}, ${name}: status ${status}, read '${got}' -- ${output}"
        return 1
      }
    done
  done
}

@test "a reader that is missing or does not parse changes no warning and no exit of a gate" {
  local state gate text='Implement clauded-docs/101.' lib copy="${BATS_TEST_TMPDIR}/copy" before
  mkdir -p "${copy}/hooks" "${copy}/scripts"
  cp "${HOOKS_DIR}"/*.sh "${copy}/hooks/"
  cp -R "${HOOKS_DIR}/lib" "${copy}/hooks/lib"
  cp -R "${GA}/scripts/lib" "${copy}/scripts/lib"
  HOOKS_DIR="${copy}/hooks"
  lib="${HOOKS_DIR}/lib/doc-ids.sh"
  mv "${lib}" "${BATS_TEST_TMPDIR}/whole"
  for gate in run_spawn_gate run_workflow_gate run_lint; do
    cp "${BATS_TEST_TMPDIR}/whole" "${lib}"
    run "${gate}" "${text}"
    before="${status}"$'\n'"${output}"
    [[ "${output}" == *VGATE-REVIEWER-001* || "${output}" == *"WARNING"* ]] || {
      echo "${gate}: no warning to keep -- ${output}"
      return 1
    }
    for state in missing unparseable; do
      if [[ "${state}" == missing ]]; then mv "${lib}" "${BATS_TEST_TMPDIR}/gone"; else printf 'if then\n' >"${lib}"; fi
      run "${gate}" "${text}"
      # the shell's own line about the library is no line of the gate
      [[ "${status}"$'\n'"$(grep -v 'doc-ids\.sh: ' <<<"${output}")" == "${before}" ]] || {
        printf '%s, %s: status %s -- %s\n--- with the reader:\n%s\n' "${gate}" "${state}" "${status}" "${output}" "${before}"
        return 1
      }
    done
  done
}
