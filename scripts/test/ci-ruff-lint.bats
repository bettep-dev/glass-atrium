#!/usr/bin/env bats
# ci-ruff-lint.bats — the gate-lint job installs ruff only from a sha256-pinned wheel and runs it with
# the repo's ruff.toml; the tree passes that rule set, so the gate stays green on a clean checkout.
# Repo-only, like ci-lint-tool-pin.bats.
#
# Run via: bats scripts/test/ci-ruff-lint.bats
# Requires: bats >= 1.5.0, bash 3.2+, git; ruff for the last test (skipped when absent)

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
RUFF_TOML="${GA}/ruff.toml"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
}

@test "ruff install: version and wheel sha256 are pinned and pip runs with --require-hashes" {
  run grep -E '^ +readonly ruff_version=[0-9]+\.[0-9]+\.[0-9]+$' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -E '^ +readonly ruff_sha256=[0-9a-f]{64}$' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -F -- '--require-hashes' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -F -- '--only-binary=:all:' "${CI_YML}"
  [ "${status}" -eq 0 ]
}

@test "ruff run: the gate calls the installed ruff, never one from PATH" {
  run grep -E '^ +"\$\{RUFF_BIN(:\?)?\}" check ' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -E '^ +ruff check' "${CI_YML}"
  [ "${status}" -ne 0 ]
}

@test "ruff.toml: selects the breakage rule families" {
  [ -f "${RUFF_TOML}" ]
  run grep -E '^select = \[.*"E9".*"F63".*"F7".*"F82".*\]$' "${RUFF_TOML}"
  [ "${status}" -eq 0 ]
}

@test "ruff: the tree passes the configured rule set" {
  command -v ruff >/dev/null 2>&1 || skip "ruff not installed"
  run ruff check --no-cache "${GA}"
  [ "${status}" -eq 0 ]
}
