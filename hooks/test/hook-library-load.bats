#!/usr/bin/env bats
# hook-library-load.bats — a hook that never blocks exits 0, with no output, when a library it loads does not parse;
# the workflow gate's offline lint, where 0 means "no warning", exits 2.
#
# Under bash 3.2 such a library ends an errexit shell with exit 2 past an `||` guard and the ERR trap, and on most
# events exit 2 blocks the call or wakes the session. One row per shape of loading, each on a real hook.
#
# Hermetic: every row runs a copy of the hooks and libraries, with a sandbox HOME and no monitor behind its port.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

setup() {
  unset CLAUDE_CODE_SESSION_ID CLAUDE_PID CLAUDE_JOB_DIR CLAUDE_CODE_ENTRYPOINT CLAUDE_PROJECT_DIR
  ROOT="${BATS_TEST_TMPDIR}/ga"
  WORKTREE="${BATS_TEST_TMPDIR}/worktree"
  export HOME="${BATS_TEST_TMPDIR}/home" GA_DATA_ROOT="${BATS_TEST_TMPDIR}/data" ATRIUM_MONITOR_PORT=1
  mkdir -p "${ROOT}/hooks" "${ROOT}/scripts" "${HOME}" "${WORKTREE}"
  cp "${GA}"/hooks/*.sh "${ROOT}/hooks/"
  cp -R "${GA}/hooks/lib" "${ROOT}/hooks/lib"
  cp "${GA}/scripts/atrium-queue.sh" "${ROOT}/scripts/"
  cp -R "${GA}/scripts/lib" "${ROOT}/scripts/lib"
  printf 'gitdir: /nonexistent/.git/worktrees/one\n' >"${WORKTREE}/.git"
}

# <hook> <agent id> → runs the sandbox copy on a Write into the linked worktree
run_hook() {
  local payload
  payload="$(jq -nc --arg path "${WORKTREE}/a.txt" --arg agent "$2" \
    '{tool_name: "Write", tool_input: {file_path: $path, content: "x"}, agent_id: $agent, session_id: "s1"}')"
  run --separate-stderr "${ROOT}/hooks/$1" <<<"${payload}"
}

@test "a library that does not parse ends a hook that never blocks with exit 0 and no output, whatever the loading shape" {
  local -a rows=(
    "guarded by a readability test|queue-listener.sh|hooks/lib/project-env-drop.sh"
    "guarded by an exit 0|queue-turn-end-check.sh|scripts/lib/queue-session.sh"
    "loaded by another library|queue-session-register.sh|scripts/lib/path-guard.sh"
    "unguarded|validate-scope-drift.sh|hooks/hook-utils.sh"
    "loaded on demand inside a function|advisory-worktree-writer-lock.sh|scripts/lib/apply-lock.sh"
  )
  local row shape hook library marker
  # another agent holds the worktree's lock → the writer-lock row reaches its on-demand load
  run_hook advisory-worktree-writer-lock.sh agent-one
  for row in "${rows[@]}"; do
    IFS='|' read -r shape hook library <<<"${row}"
    marker="${BATS_TEST_TMPDIR}/${hook}.loaded"
    cp "${ROOT}/${library}" "${BATS_TEST_TMPDIR}/intact"
    printf '\n: >"%s"\n' "${marker}" >>"${ROOT}/${library}"
    run_hook "${hook}" agent-two
    [[ "${status}" -eq 0 && -e "${marker}" ]] || {
      echo "${shape}: ${hook} never loaded ${library}: exit ${status}: ${output} ${stderr}"
      return 1
    }
    printf 'if then\n' >"${ROOT}/${library}"
    run_hook "${hook}" agent-two
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "${shape}: ${hook} with a broken ${library}: exit ${status}: ${output} ${stderr}"
      return 1
    }
    cp "${BATS_TEST_TMPDIR}/intact" "${ROOT}/${library}"
  done
}

@test "a library that does not parse ends the workflow gate's lint with exit 2 and its hook mode with exit 0" {
  local gate="${ROOT}/hooks/enforce-workflow-verify-stage.sh"
  local script="agent('glass-atrium-dev-shell',{goal:'implement'})"
  local library payload
  payload="$(jq -nc --arg script "${script}" '{tool_name: "Workflow", tool_input: {script: $script}}')"
  for library in project-env-drop.sh pipe-drain.sh; do
    cp "${ROOT}/hooks/lib/${library}" "${BATS_TEST_TMPDIR}/intact"
    printf 'if then\n' >"${ROOT}/hooks/lib/${library}"
    run --separate-stderr "${gate}" --lint <<<"${script}"
    [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == *"${library}"* ]] || {
      echo "lint with a broken ${library}: exit ${status}: ${output} ${stderr}"
      return 1
    }
    run --separate-stderr "${gate}" <<<"${payload}"
    [[ "${status}" -eq 0 && -z "${output}" && "${stderr}" == *"${library}"* ]] || {
      echo "hook mode with a broken ${library}: exit ${status}: ${output} ${stderr}"
      return 1
    }
    cp "${BATS_TEST_TMPDIR}/intact" "${ROOT}/hooks/lib/${library}"
  done
}
