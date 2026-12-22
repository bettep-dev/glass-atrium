#!/usr/bin/env bats
# ci-macos-suites.bats — the macOS workflow runs every bats file of ci.yml test-bash's suite roots
# under the system bash 3.2, a failing suite fails its run, and it starts on the changes ci.yml's
# bash and python filters claim. Runs the job's real step bodies on a small checkout with a stub bats.
#
# Run via: bats scripts/test/ci-macos-suites.bats
# Requires: bats >= 1.5.0, bash 3.2+, GNU parallel (the suite rows skip without it)

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
MACOS_YML="${GA}/.github/workflows/macos-suites.yml"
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

# Text of the job <id> of the workflow <file>, comments included.
_get_job() {
  awk -v job="$2" '
    $0 == "  " job ":" { in_job = 1; print; next }
    in_job && /^  [a-z]/ { exit }
    in_job
  ' "$1"
}

# Ids of the jobs of the workflow <file>, one per line.
_get_job_ids() {
  awk '/^jobs:/ { in_jobs = 1; next } in_jobs && /^  [a-z][a-z0-9-]*:$/ { sub(/:$/, "", $1); print $1 }' "$1"
}

# Lines under the top-level <key> of the workflow <file>, without comments and blank lines.
_get_top_block() {
  awk -v key="$2:" '
    $0 == key { in_block = 1; next }
    in_block && /^[^ #]/ { exit }
    in_block && NF && !/^ *#/
  ' "$1"
}

# `<event> <branches>` per trigger of the workflow <file>.
_get_trigger_branches() {
  local triggers
  triggers="$(_get_top_block "$1" '"on"')"
  awk '/^  [a-z_]+:$/ { event = $1 } /^    branches:/ { sub(/^ */, ""); print event, $0 }' <<<"${triggers}"
}

# The tracked files the ci.yml detect-changes filters <key>... claim together, in byte order.
_get_claimed_files() {
  local key glob globs
  local -a specs=()
  for key in "$@"; do
    globs="$(get_filter_globs "${CI_YML}" "${key}")"
    [[ -n "${globs}" ]] || return 1
    while IFS= read -r glob; do
      specs+=(":(glob)${glob}")
    done <<<"${globs}"
  done
  git -C "${GA}" ls-files -- "${specs[@]}"
}

# The lines of <first> that <second> lacks, both in byte order.
_get_only_in_first() {
  LC_ALL=C comm -23 <(printf '%s\n' "$1") <(printf '%s\n' "$2")
}

# The tracked files that start the macOS workflow, in byte order: its push `paths:` patterns applied in
# order, a `!` pattern taking files out again.
_get_starting_files() {
  local pattern patterns files matched
  patterns="$(awk '
    /^    paths: &suite-paths$/ { in_paths = 1; next }
    in_paths && /^ *#/ { next }
    in_paths && !/^      - / { exit }
    in_paths { gsub(/^      - .|.$/, ""); print }
  ' "${MACOS_YML}")"
  files=""
  while IFS= read -r pattern; do
    matched="$(git -C "${GA}" ls-files -- ":(glob)${pattern#!}")"
    if [[ "${pattern}" == '!'* ]]; then
      files="$(_get_only_in_first "${files}" "${matched}")"
    else
      files="$(LC_ALL=C sort -u <<<"${files}"$'\n'"${matched}")"
    fi
  done <<<"${patterns}"
  sed '/^$/d' <<<"${files}"
}

# The bats roots of test-bash's matrix, one per line, sorted, each once.
_get_matrix_roots() {
  local job roots
  job="$(_get_job "${CI_YML}" test-bash)"
  roots="$(awk '{ sub(/^ *(- )?/, "") } /^root: / { print $2 }' <<<"${job}")"
  sort -u <<<"${roots}"
}

# The roots the macOS job hands its steps, as one space-separated line.
_get_suite_roots() {
  local job
  job="$(_get_job "${MACOS_YML}" test-macos)"
  sed -n 's/^      SUITE_ROOTS: //p' <<<"${job}"
}

# The `Install bats` step of the job <id> of the workflow <file>: its pinned action and every input.
_get_bats_install() {
  local job
  job="$(_get_job "$1" "$2")"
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
  want_install="$(_get_bats_install "${CI_YML}" test-bash)"
  install="$(_get_bats_install "${MACOS_YML}" test-macos)"
  [[ "${want_install}" == *bats-version:* && "${install}" == "${want_install}" ]] || {
    printf 'bats install of test-macos:\n%s\nof test-bash:\n%s\n' "${install}" "${want_install}"
    return 1
  }
}

@test "macOS suites: every bats file of every root runs, and one failing file in any root fails the step" {
  local want root roots
  command -v parallel >/dev/null 2>&1 || skip "GNU parallel is not installed"
  get_step_run_body "${MACOS_YML}" macos-bats >"${BODY}"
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
  get_step_run_body "${MACOS_YML}" macos-bats >"${BODY}"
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
  get_step_run_body "${MACOS_YML}" macos-bash >"${BODY}"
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

@test "macOS suites: nothing in the workflow carries continue-on-error, which would show a failure as green" {
  run grep -nE '^[^#]*continue-on-error:' "${MACOS_YML}"
  [[ "${status}" -eq 1 ]] || {
    echo "${output}"
    return 1
  }
}

@test "macOS suites: the job is the only one of its own workflow, and no ci.yml job runs it" {
  local ids ci_ids
  ids="$(_get_job_ids "${MACOS_YML}")"
  ci_ids="$(_get_job_ids "${CI_YML}")"
  [[ "${ids}" == test-macos && "${ci_ids}" == *test-bash* && "${ci_ids}" != *test-macos* ]] || {
    printf 'jobs of macos-suites.yml:\n%s\njobs of ci.yml:\n%s\n' "${ids}" "${ci_ids}"
    return 1
  }
  run grep -nE '^ +(id: macos-bats|SUITE_ROOTS:.*)$' "${CI_YML}"
  [[ "${status}" -eq 1 ]] || {
    echo "ci.yml runs the macOS suites: ${output}"
    return 1
  }
}

@test "macOS suites: the workflow token reads contents only, and no job widens it" {
  local grants
  grants="$(_get_top_block "${MACOS_YML}" permissions)"
  [[ "${grants}" == '  contents: read' ]] || {
    printf 'workflow permissions:\n%s\n' "${grants}"
    return 1
  }
  run grep -nE '^ +permissions:|secrets\.' "${MACOS_YML}"
  [[ "${status}" -eq 1 ]] || {
    echo "a job grant or a secret: ${output}"
    return 1
  }
}

@test "macOS suites: a newer run of the same ref cancels this workflow's run, never a ci run" {
  local own ci_own
  own="$(_get_top_block "${MACOS_YML}" concurrency)"
  ci_own="$(_get_top_block "${CI_YML}" concurrency)"
  # shellcheck disable=SC2016  # the literal text of workflow expressions
  [[ "${own}" == '  group: macos-suites-${{ github.ref }}
  cancel-in-progress: true' && "${ci_own}" == '  group: ci-${{ github.ref }}'* ]] || {
    printf 'concurrency of macos-suites.yml:\n%s\nof ci.yml:\n%s\n' "${own}" "${ci_own}"
    return 1
  }
}

@test "macOS suites: it starts on ci.yml's events and branches, for every change but a monitor-only one" {
  local triggers want_triggers all suites monitor monitor_only want got missing extra
  triggers="$(_get_trigger_branches "${MACOS_YML}")"
  want_triggers="$(_get_trigger_branches "${CI_YML}")"
  [[ "${want_triggers}" == *push:*pull_request:* && "${triggers}" == "${want_triggers}" ]] || {
    printf 'triggers of macos-suites.yml:\n%s\nof ci.yml:\n%s\n' "${triggers}" "${want_triggers}"
    return 1
  }
  # both events take the one list
  run grep -cE '^    paths(-ignore)?: ' "${MACOS_YML}"
  [[ "${output}" == 2 ]] && grep -qx '    paths: \*suite-paths' "${MACOS_YML}" || {
    echo "push and pull_request do not share one paths list"
    return 1
  }
  # a file that only the monitor filter claims starts no run; one no filter claims does
  all="$(git -C "${GA}" ls-files)"
  suites="$(_get_claimed_files bash python)"
  monitor="$(_get_claimed_files monitor)"
  monitor_only="$(_get_only_in_first "${monitor}" "${suites}")"
  [[ -n "${suites}" && -n "${monitor_only}" ]] || {
    echo "no bash, python or monitor-only file found through ci.yml's filters"
    return 1
  }
  want="$(_get_only_in_first "${all}" "${monitor_only}")"
  got="$(_get_starting_files)"
  missing="$(_get_only_in_first "${want}" "${got}")"
  extra="$(_get_only_in_first "${got}" "${want}")"
  [[ -z "${missing}${extra}" ]] || {
    printf 'must start the macOS workflow, but do not:\n%s\nmonitor-only, yet start it:\n%s\n' \
      "${missing}" "${extra}"
    return 1
  }
}
