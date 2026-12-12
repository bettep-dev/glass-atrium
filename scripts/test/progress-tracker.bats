#!/usr/bin/env bats
# progress-tracker.sh — where progress files are written. They live in Claude Code's
# project memory dir: CLAUDE_CONFIG_DIR when set, else ~/.claude; GA_PROGRESS_DIR
# overrides the whole path. Hermetic: HOME and GA_DATA_ROOT point into a per-test
# sandbox, so the real home and data root are never touched.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
TRACKER="${GA}/scripts/progress-tracker.sh"

setup() {
  [[ -f "${TRACKER}" ]] || skip "progress-tracker.sh not found: ${TRACKER}"
  SANDBOX="${BATS_TEST_TMPDIR}/sandbox"
  mkdir -p "${SANDBOX}/home"
  export HOME="${SANDBOX}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  unset CLAUDE_CONFIG_DIR GA_PROGRESS_DIR
  ENCODED="-${HOME#/}"
  ENCODED="${ENCODED//\//-}"
}

@test "progress_init writes under ~/.claude/projects/<home-encoded>/memory by default" {
  run bash "${TRACKER}" progress_init "Release checklist"
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == "${HOME}/.claude/projects/${ENCODED}/memory/progress-release-checklist.md" ]] || return 1
  [ -f "${output}" ] || return 1
}

@test "progress_init follows CLAUDE_CONFIG_DIR when it is set" {
  CLAUDE_CONFIG_DIR="${HOME}/.claude-alt" run bash "${TRACKER}" progress_init "Release checklist"
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == "${HOME}/.claude-alt/projects/${ENCODED}/memory/progress-release-checklist.md" ]] || return 1
  [ -f "${output}" ] || return 1
  [ ! -e "${HOME}/.claude/projects" ] || return 1
}

@test "GA_PROGRESS_DIR overrides the whole directory, and progress_list_open reads the same place" {
  local dir="${SANDBOX}/progress"
  GA_PROGRESS_DIR="${dir}" run bash "${TRACKER}" progress_init "Release checklist"
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == "${dir}/progress-release-checklist.md" ]] || return 1
  GA_PROGRESS_DIR="${dir}" run bash "${TRACKER}" progress_list_open
  [ "${status}" -eq 0 ] || return 1
  [[ "${output}" == "${dir}/progress-release-checklist.md" ]] || return 1
}
