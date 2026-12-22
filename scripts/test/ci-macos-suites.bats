#!/usr/bin/env bats
# ci-macos-suites.bats — the macOS job runs every bats file of test-bash's suite roots under the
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

# Text of the ci.yml job <id>, comments included.
_get_job() {
  awk -v job="$1" '
    $0 == "  " job ":" { in_job = 1; print; next }
    in_job && /^  [a-z]/ { exit }
    in_job
  ' "${CI_YML}"
}

# The bats roots of test-bash's matrix, one per line, sorted, each once.
_get_matrix_roots() {
  local job roots
  job="$(_get_job test-bash)"
  roots="$(awk '{ sub(/^ *(- )?/, "") } /^root: / { print $2 }' <<<"${job}")"
  sort -u <<<"${roots}"
}

# The roots the macOS job hands its steps, as one space-separated line.
_get_suite_roots() {
  local job
  job="$(_get_job test-macos)"
  sed -n 's/^      SUITE_ROOTS: //p' <<<"${job}"
}

# The `Install bats` step of the ci.yml job <id>: its pinned action and every input.
_get_bats_install() {
  local job
  job="$(_get_job "$1")"
  awk '
    /^      - name: Install bats$/ { in_step = 1; print; next }
    in_step && (/^      - / || !NF || /^ *#/) { exit }
    in_step
  ' <<<"${job}"
}

# A checkout with one bats file per root of test-bash plus a nested one, and a bats stub that
# records the file it was given and fails on a file holding the word `broken`.
_make_checkout() {
  local dir roots
  roots="$(_get_matrix_roots)"
  while IFS= read -r dir; do
    mkdir -p "${CHECKOUT}/${dir:?}"
    printf 'fine\n' >"${CHECKOUT}/${dir}/a.bats"
  done <<<"${roots}"$'\n'test/nested
  cat >"${STUB_BIN}/bats" <<'STUB'
#!/bin/bash
for file in "$@"; do :; done
printf '%s\n' "${file}" >>"${BATS_STUB_LOG:?}"
! grep -q broken "${file}"
STUB
  chmod +x "${STUB_BIN}/bats"
}

_run_suites_step() {
  local suite_roots
  suite_roots="$(_get_suite_roots)"
  : >"${BATS_TEST_TMPDIR}/ran.log"
  cd "${CHECKOUT}" || return 1
  run env PATH="${STUB_BIN}:${PATH}" BATS_STUB_LOG="${BATS_TEST_TMPDIR}/ran.log" \
    SUITE_ROOTS="${suite_roots}" PARALLEL_SHELL=/bin/bash bash --noprofile --norc -e "${BODY}" </dev/null
  RAN="$(sort "${BATS_TEST_TMPDIR}/ran.log")"
}

@test "macOS suites: the job takes its suite roots and its bats install from test-bash" {
  local roots want_roots install want_install
  want_roots="$(_get_matrix_roots)"
  roots="$(_get_suite_roots)"
  roots="$(tr ' ' '\n' <<<"${roots}")"
  roots="$(sort <<<"${roots}")"
  [[ -n "${want_roots}" && "${roots}" == "${want_roots}" ]] || {
    printf 'SUITE_ROOTS of test-macos:\n%s\nroots of the test-bash matrix:\n%s\n' "${roots}" "${want_roots}"
    return 1
  }
  want_install="$(_get_bats_install test-bash)"
  install="$(_get_bats_install test-macos)"
  [[ "${want_install}" == *bats-version:* && "${install}" == "${want_install}" ]] || {
    printf 'bats install of test-macos:\n%s\nof test-bash:\n%s\n' "${install}" "${want_install}"
    return 1
  }
}

@test "macOS suites: every bats file of every root runs, and one failing file in any root fails the step" {
  local want root roots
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

  roots="$(_get_matrix_roots)"
  while IFS= read -r root; do
    printf 'broken\n' >"${CHECKOUT}/${root}/broken.bats"
    _run_suites_step
    [[ "${status}" -ne 0 ]] || {
      printf '%s holds a failing file, yet the step passed\n%s\n' "${root}" "${output}"
      return 1
    }
    printf 'fine\n' >"${CHECKOUT}/${root}/broken.bats"
  done <<<"${roots}"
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
  job="$(_get_job test-macos)"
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
