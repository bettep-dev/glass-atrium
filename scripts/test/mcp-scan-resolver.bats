#!/usr/bin/env bats
# mcp-scan-resolver.bats — the token-audit skill's MCP scan starts its PyYAML measurement under the
# interpreter scripts/lib/ga-python.sh names. The resolver lives in the install tree and ships with
# every install. The scan finds that tree from its own real path (the skill is linked into
# ~/.claude/skills from the tree), then at the default install directory, and nowhere the
# environment names. When the resolver is at neither place the scan stops in its precondition
# probe, with a line that names both.
#
# Hermetic: HOME is the test's own directory; `claude` is a stub that must never be reached. The
# rows run a copy of the scan (or a link to a copy), never the checkout's own file, whose tree
# holds a resolver.

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
SCAN_SOURCE="${GA}/skills/glass-atrium-ops-token-audit/mcp-scan.sh"
SKILL="glass-atrium-ops-token-audit"

setup() {
  export HOME="${BATS_TEST_TMPDIR}/home"
  export GA_DATA_ROOT="${HOME}/.glass-atrium"
  STUB_BIN="${BATS_TEST_TMPDIR}/bin"
  CALLED="${BATS_TEST_TMPDIR}/claude-called"
  SKILL_DIR="${HOME}/.claude/skills/${SKILL}"
  mkdir -p "${HOME}/.claude/skills" "${STUB_BIN}"
  printf '#!/bin/sh\n: >"%s"\nexit 0\n' "${CALLED}" >"${STUB_BIN}/claude"
  chmod +x "${STUB_BIN}/claude"
}

# copied_skill — the skill as a plain directory under ~/.claude/skills, with no tree behind it.
copied_skill() {
  mkdir -p "${SKILL_DIR}"
  cp "${SCAN_SOURCE}" "${SKILL_DIR}/mcp-scan.sh"
  : >"${SKILL_DIR}/thresholds.yaml"
}

# linked_skill TREE — an install tree at TREE holding the skill, linked into ~/.claude/skills.
linked_skill() {
  mkdir -p "$1/skills/${SKILL}"
  cp "${SCAN_SOURCE}" "$1/skills/${SKILL}/mcp-scan.sh"
  : >"$1/skills/${SKILL}/thresholds.yaml"
  ln -s "$1/skills/${SKILL}" "${SKILL_DIR}"
}

# marked_resolver TREE CODE — a resolver in TREE that ends the scan with CODE the moment it is
# sourced, so the row sees which file the scan took.
marked_resolver() {
  mkdir -p "$1/scripts/lib"
  printf 'exit %s\n' "$2" >"$1/scripts/lib/ga-python.sh"
}

run_scan() {
  PATH="${STUB_BIN}:${PATH}" run "$@" bash "${SKILL_DIR}/mcp-scan.sh"
}

@test "a skill with no resolver beside it or at the default install stops with exit 2 before claude runs" {
  copied_skill
  run_scan
  [[ "${status}" -eq 2 ]] || {
    echo "expected exit 2, got ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"ERROR: cannot source the interpreter resolver"* ]] || {
    echo "${output}"
    return 1
  }
  # the scan names the place beside its own real path (a temp directory can sit behind a link)
  local real_dir
  real_dir="$(cd -- "${SKILL_DIR}" && pwd -P)"
  [[ "${output}" == *"${real_dir}/../../scripts/lib/ga-python.sh"* &&
    "${output}" == *"${HOME}/.glass-atrium/scripts/lib/ga-python.sh"* ]] || {
    echo "the line does not name both places: ${output}"
    return 1
  }
  [[ ! -e "${CALLED}" ]] || {
    echo "the scan reached claude"
    return 1
  }
}

@test "a skill linked from an install tree somewhere else takes that tree's resolver" {
  local tree="${BATS_TEST_TMPDIR}/opt/glass atrium"
  linked_skill "${tree}"
  marked_resolver "${tree}" 71
  # a resolver at the default place too: the tree the skill lives in wins
  marked_resolver "${HOME}/.glass-atrium" 72
  run_scan
  [[ "${status}" -eq 71 ]] || {
    echo "expected the linked tree's resolver (71), got ${status}: ${output}"
    return 1
  }
}

@test "a copied skill takes the resolver of the default install directory" {
  copied_skill
  marked_resolver "${HOME}/.glass-atrium" 72
  run_scan
  [[ "${status}" -eq 72 ]] || {
    echo "expected the default install's resolver (72), got ${status}: ${output}"
    return 1
  }
}

@test "no name in the environment moves the place the resolver is sourced from" {
  local other="${BATS_TEST_TMPDIR}/named-by-env"
  copied_skill
  marked_resolver "${other}" 73
  mkdir -p "${other}/venv"
  run_scan env GA_ROOT="${other}" GA_DIR="${other}" GA_DATA_ROOT="${other}" GA_TARGET_HOME="${other}"
  [[ "${status}" -eq 2 ]] || {
    echo "expected exit 2 (nothing at the two places), got ${status}: ${output}"
    return 1
  }
  [[ ! -e "${CALLED}" ]] || {
    echo "the scan reached claude"
    return 1
  }
}
