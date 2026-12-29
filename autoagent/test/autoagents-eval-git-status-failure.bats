#!/usr/bin/env bats
# autoagents-eval.sh default-path suite: the git-status failure contract plus the startup
# precondition ahead of it.
# Pins that a GENUINE git failure on the default/manual path loud-fails (captured
# git stderr + named exit 5) instead of collapsing into the empty filter result
# and the affirmative-false "no changes — exit" success. Under pipefail the old
# single pipeline reported the RIGHTMOST status, so a trailing grep no-match (1)
# was indistinguishable from a git 128 — that indistinguishability is the defect.
# Row 1 pins that loud-fail; rows 2-4 guard the legitimate no-match path, the
# changed-file data path, and the mode-2 (--unstaged) runner contract; row 5 pins
# the startup precondition — a missing shared library exits 6 before any scan.
#
# Assertion idiom: `[[ ... ]] || return 1`. @test bodies run under errexit, but a
# bare non-final `[[ ]]` is exempt under macOS bash 3.2.57 and DOES gate from bash
# 4.4 onward (measured 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15; CI runs 5.3.9, bats 1.13.0
# on both operational legs — bash is the variable, not bats), so every assertion is
# routed through `|| return 1` to gate on both legs.
#
# Hermetic: a per-test fake HOME supplies both the AGENTS_DIR the script cd's
# into and the sourced llm-preflight stub, so nothing under the live tree is read
# or written. The git failure is produced by the real git against a NON-repo
# sandbox (GIT_CEILING_DIRECTORIES stops the upward discovery walk) — no PATH
# shim, which would lose to the script's own /opt/homebrew/bin PATH prepend.
#
# Run via: bats autoagent/test/autoagents-eval-git-status-failure.bats
# Requires: bats >= 1.5.0, bash 3.2+, git

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/autoagents-eval.sh"

# make_sandbox — fake HOME with $1 = repo|norepo deciding whether the agents dir
# is a git work tree. The preflight stub always REFUSES: every row that gets past
# the git-status block must stop at a deterministic seam, never at a real LLM.
make_sandbox() {
  local kind="${1}"
  FAKE_HOME="${BATS_TEST_TMPDIR}/home-${kind}"
  AGENTS="${FAKE_HOME}/.claude/agents"
  mkdir -p "${AGENTS}" "${FAKE_HOME}/.glass-atrium/scripts/lib"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${GA}/scripts/lib/atrium-config.sh" "${FAKE_HOME}/.glass-atrium/scripts/lib/"
  cat >"${FAKE_HOME}/.glass-atrium/scripts/llm-preflight.sh" <<'STUB'
llm_preflight() {
  echo "stubbed preflight refusal"
  return 1
}
STUB
  CLAUDE_STUB="${FAKE_HOME}/claude-stub"
  printf '%s\n' '#!/bin/sh' 'echo "RESULT: PASS"' >"${CLAUDE_STUB}"
  chmod +x "${CLAUDE_STUB}"
  if [[ "${kind}" == "repo" ]]; then
    git -C "${AGENTS}" init -q
    git -C "${AGENTS}" config user.email "t@e.st"
    git -C "${AGENTS}" config user.name "t"
  fi
}

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "autoagents-eval.sh absent"
}

@test "git status failure loud-fails with exit 5 and the captured git stderr" {
  make_sandbox norepo
  run --separate-stderr -5 env \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" \
    AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}"
  [[ "${stderr}" == *"git status failed"* ]] || return 1
  [[ "${stderr}" == *"not a git repository"* ]] || return 1
  [[ "${output}" != *"no changes"* ]] || return 1
}

@test "legitimate no-match keeps the quiet no-changes exit 0" {
  make_sandbox repo
  run --separate-stderr -0 env \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" \
    AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}"
  [[ -z "${output}" ]] || return 1
  [[ "${stderr}" != *"git status failed"* ]] || return 1
}

@test "a changed .md still reaches the eval path" {
  make_sandbox repo
  printf 'x\n' >"${AGENTS}/t2-probe.md"
  run --separate-stderr -1 env \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" \
    AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}"
  [[ "${output}" == *"RESULT: FAIL"* ]] || return 1
  [[ "${output}" == *"LLM preflight failed"* ]] || return 1
}

@test "mode-2 --unstaged path is untouched by the conversion" {
  make_sandbox norepo
  run --separate-stderr -1 env \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" \
    AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
    bash "${REAL_SCRIPT}" --unstaged "t2-probe.md"
  [[ "${output}" == *"RESULT: FAIL"* ]] || return 1
  [[ "${stderr}" != *"git status failed"* ]] || return 1
}

@test "a missing shared library stops the run with exit 6 before any scan" {
  local row lib want_text lib_dir
  make_sandbox repo
  lib_dir="${FAKE_HOME}/.glass-atrium/scripts/lib"
  printf 'x\n' >"${AGENTS}/t2-probe.md"
  for row in \
    "path-guard.sh|cannot source the shared path guard" \
    "atrium-config.sh|cannot source the config accessors"; do
    IFS='|' read -r lib want_text <<<"${row}"
    mv -- "${lib_dir}/${lib}" "${BATS_TEST_TMPDIR}/${lib}.moved"
    run --separate-stderr env \
      HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
      GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" \
      AUTOAGENTS_EVAL_CLAUDE_BIN="${CLAUDE_STUB}" \
      bash "${REAL_SCRIPT}"
    mv -- "${BATS_TEST_TMPDIR}/${lib}.moved" "${lib_dir}/${lib}"
    [[ "${status}" -eq 6 && "${stderr}" == *"${want_text}"* && "${output}" != *"RESULT:"* ]] || {
      echo "${lib}: status ${status}; stdout ${output:0:200}; stderr ${stderr:0:300}"
      return 1
    }
  done
}
