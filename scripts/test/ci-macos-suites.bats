#!/usr/bin/env bats
# ci-macos-suites.bats — the macOS job runs every bats file of the four suite roots under the
# system bash 3.2, and a failing suite fails the job. Runs the job's real step bodies on a
# small checkout with a stub bats.
#
# Run via: bats scripts/test/ci-macos-suites.bats
# Requires: bats >= 1.5.0, bash 3.2+, GNU parallel (the suite rows skip without it)

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
  BODY="${BATS_TEST_TMPDIR:?}/step.sh"
  STUB_BIN="${BATS_TEST_TMPDIR}/bin"
  CHECKOUT="${BATS_TEST_TMPDIR}/checkout"
  mkdir -p "${STUB_BIN}" "${CHECKOUT}"
}

# A checkout with one bats file per root plus a nested one, and a bats stub that records the
# file it was given and fails on a file holding the word `broken`.
_make_checkout() {
  local file
  for file in test/a test/nested/a hooks/test/b scripts/test/c autoagent/test/d; do
    mkdir -p "${CHECKOUT}/${file%/*}"
    printf 'fine\n' >"${CHECKOUT}/${file}.bats"
  done
  cat >"${STUB_BIN}/bats" <<'STUB'
#!/bin/bash
for file in "$@"; do :; done
printf '%s\n' "${file}" >>"${BATS_STUB_LOG:?}"
! grep -q broken "${file}"
STUB
  chmod +x "${STUB_BIN}/bats"
}

_run_suites_step() {
  : >"${BATS_TEST_TMPDIR}/ran.log"
  cd "${CHECKOUT}" || return 1
  run env PATH="${STUB_BIN}:${PATH}" BATS_STUB_LOG="${BATS_TEST_TMPDIR}/ran.log" \
    PARALLEL_SHELL=/bin/bash bash --noprofile --norc -e "${BODY}" </dev/null
  RAN="$(sort "${BATS_TEST_TMPDIR}/ran.log")"
}

@test "macOS suites: every bats file of the four roots runs, and one failing file in any root fails the step" {
  local want root
  command -v parallel >/dev/null 2>&1 || skip "GNU parallel is not installed"
  get_step_run_body "${CI_YML}" macos-bats >"${BODY}"
  _make_checkout
  want="$(find "${CHECKOUT}" -name '*.bats')"
  want="$(sort <<<"${want}")"

  _run_suites_step
  [[ "${status}" -eq 0 && "${RAN}" == "${want}" ]] || {
    printf 'all files pass: exit %s\n%s\nran:\n%s\nwant:\n%s\n' \
      "${status}" "${output}" "${RAN}" "${want}"
    return 1
  }

  for root in test hooks/test scripts/test autoagent/test; do
    printf 'broken\n' >"${CHECKOUT}/${root}/broken.bats"
    _run_suites_step
    [[ "${status}" -ne 0 ]] || {
      printf '%s holds a failing file, yet the step passed\n%s\n' "${root}" "${output}"
      return 1
    }
    printf 'fine\n' >"${CHECKOUT}/${root}/broken.bats"
  done
}

@test "macOS suites: a missing suite root fails the step instead of passing on the rest" {
  command -v parallel >/dev/null 2>&1 || skip "GNU parallel is not installed"
  get_step_run_body "${CI_YML}" macos-bats >"${BODY}"
  _make_checkout
  mv "${CHECKOUT}/autoagent" "${CHECKOUT}/moved"
  _run_suites_step
  [[ "${status}" -ne 0 ]] || {
    echo "${output}"
    return 1
  }
}

@test "macOS suites: the job stops when the bash on PATH is not 3.2" {
  local name version want
  get_step_run_body "${CI_YML}" macos-bash >"${BODY}"
  while IFS=';' read -r name version want; do
    printf '#!/bin/bash\necho %s\n' "${version}" >"${STUB_BIN}/bash"
    chmod +x "${STUB_BIN}/bash"
    run env PATH="${STUB_BIN}:${PATH}" /bin/bash --noprofile --norc -e "${BODY}" </dev/null
    [[ "${want}" == pass && "${status}" -eq 0 || "${want}" == fail && "${status}" -eq 1 ]] || {
      echo "${name}: want ${want}, got exit ${status}"
      echo "${output}"
      return 1
    }
  done <<'ROWS'
the system bash;3.2;pass
a newer bash first on PATH;5.3;fail
ROWS
}

@test "macOS suites: no step of the job carries continue-on-error, which would show its failure as green" {
  local job
  job="$(awk '/^  test-macos:$/ { on = 1; print; next } on && /^  [a-z]/ { exit } on' "${CI_YML}")"
  [[ -n "${job}" ]] || {
    echo "no test-macos job in ci.yml"
    return 1
  }
  run grep -nE '^      .*continue-on-error:' <<<"${job}"
  [[ "${status}" -eq 1 ]] || {
    echo "${output}"
    return 1
  }
}
