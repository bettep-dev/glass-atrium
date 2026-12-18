#!/usr/bin/env bats
# ci-mypy-typecheck.bats — the gate-lint job installs mypy and its runtime dependencies only from
# sha256-pinned wheels and runs it with the repo's mypy.ini; the modules that file lists pass it, so
# the gate stays green on a clean checkout. Repo-only, like ci-ruff-lint.bats.
#
# Run via: bats scripts/test/ci-mypy-typecheck.bats
# Requires: bats >= 1.5.0, bash 3.2+, git; mypy and psycopg for the last test (skipped when absent)

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
MYPY_INI="${GA}/mypy.ini"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
}

@test "mypy install: mypy and each runtime dependency are pinned by version and wheel sha256" {
  run grep -E '^ +readonly mypy_version=[0-9]+\.[0-9]+\.[0-9]+$' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -E '^ +readonly mypy_sha256=[0-9a-f]{64}$' "${CI_YML}"
  [ "${status}" -eq 0 ]
  # --no-deps installs exactly the listed wheels, so every dependency carries its own pin.
  local dependency
  for dependency in ast-serialize librt mypy-extensions pathspec typing-extensions; do
    run grep -E "^ +'${dependency}==[0-9]+\.[0-9]+\.[0-9]+ --hash=sha256:[0-9a-f]{64}' \\\\$" "${CI_YML}"
    [ "${status}" -eq 0 ]
  done
  run grep -cE -- '--only-binary=:all: --require-hashes -r "\$\{RUNNER_TEMP\}/mypy-requirements\.txt"$' "${CI_YML}"
  [ "${output}" -eq 1 ]
}

@test "mypy install: psycopg is pinned by wheel sha256 at the version requirements.txt pins" {
  local shipped
  shipped="$(sed -n 's/^psycopg==\([0-9][0-9.]*\)$/\1/p' "${GA}/requirements.txt")"
  [[ "${shipped}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    echo "no psycopg pin in requirements.txt: ${shipped}"
    return 1
  }
  run grep -cE "^ +'psycopg==${shipped//./\\.} --hash=sha256:[0-9a-f]{64}' \\\\$" "${CI_YML}"
  [ "${output}" -eq 1 ] || {
    echo "the gate does not pin psycopg==${shipped} by sha256: ${output}"
    return 1
  }
}

@test "mypy.ini: the DB modules are read against the driver, no import is waved through" {
  run grep -E '^[[:space:]]*ignore_missing_imports' "${MYPY_INI}"
  [ "${status}" -ne 0 ]
}

@test "mypy run: the gate calls the installed mypy, never one from PATH" {
  run grep -E '^ +"\$\{MYPY_BIN\}" --cache-dir=/dev/null$' "${CI_YML}"
  [ "${status}" -eq 0 ]
  run grep -E '^ +(python3? -m )?mypy( |$)' "${CI_YML}"
  [ "${status}" -ne 0 ]
}

@test "mypy.ini: bodies are checked, Optional is explicit, stale ignores are reported" {
  [ -f "${MYPY_INI}" ]
  local setting
  for setting in check_untyped_defs disallow_untyped_defs no_implicit_optional warn_unused_ignores; do
    run grep -E "^${setting} = True$" "${MYPY_INI}"
    [ "${status}" -eq 0 ]
  done
}

@test "mypy.ini: no module is silenced" {
  # Any follow_imports override counts: `silent` reads a module without reporting its findings.
  run grep -E '^[[:space:]]*(ignore_errors|follow_imports)' "${MYPY_INI}"
  [ "${status}" -ne 0 ]
}

@test "mypy.ini: the modules split out of daemon_cycle.py are in scope" {
  run grep -E '^ +autoagent/daemon_cycle_parts,$' "${MYPY_INI}"
  [ "${status}" -eq 0 ]
}

@test "mypy: the listed modules pass the configured checks" {
  command -v mypy >/dev/null 2>&1 || skip "mypy not installed"
  # the gate installs psycopg beside mypy (ci.yml); without it the DB modules cannot be read
  python3 -c 'import psycopg' >/dev/null 2>&1 || skip "psycopg not installed beside mypy"
  cd "${GA}"
  run mypy --cache-dir=/dev/null
  [ "${status}" -eq 0 ]
}
