#!/usr/bin/env bats
# ci-lint-tool-pin.bats — actionlint and shellcheck come only from archives matching pinned sha256
# digests, and every lint step runs the installed shellcheck, never one on PATH: the gate-lint
# job's over workflow and composite action run: bodies, the test-bash job's over delete targets.
# Runs the real step bodies against stub tools; repo-only, like ci-change-filter-coverage.
#
# Run via: bats scripts/test/ci-lint-tool-pin.bats
# Requires: bats >= 1.5.0, bash 3.2+, sha256sum, tar with gzip + xz, git, shellcheck

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
SHELLCHECK_YML="${GA}/.github/actions/install-pinned-shellcheck/action.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/ is absent from a consumer install"
}

# curl stub: serves, for each release URL, a well-formed archive holding a fake tool — so an
# install that extracted before verifying would leave that fake tool behind.
_create_curl_stub() {
  local bin_dir="$1"
  mkdir -p "${bin_dir}"
  cat >"${bin_dir}/curl" <<'STUB'
#!/usr/bin/env bash
set -Eeuo pipefail
out="" url=""
while (($#)); do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
name="${url##*/}"
case "${name}" in
  *.tar.gz)
    printf '#!/bin/sh\n' >"${FIXTURE_DIR:?}/actionlint"
    tar -czf "${out}" -C "${FIXTURE_DIR}" actionlint
    ;;
  *.tar.xz)
    dir="${name%%.linux*}"
    mkdir -p "${FIXTURE_DIR:?}/${dir}"
    printf '#!/bin/sh\n' >"${FIXTURE_DIR}/${dir}/shellcheck"
    tar -cJf "${out}" -C "${FIXTURE_DIR}" "${dir}"
    ;;
  *) exit 22 ;;
esac
STUB
  chmod +x "${bin_dir}/curl"
}

# A tool stub that prints <version_line> for a version query and records every other call with
# its own path, so a call through PATH is told apart from a call to the installed tool.
_create_tool_stub() {
  local path="$1" version_line="$2"
  mkdir -p "${path%/*}"
  cat >"${path}" <<STUB
#!/usr/bin/env bash
case "\$1" in
  --version | -version) printf '%s\n' '${version_line}'; exit 0 ;;
esac
printf '%s %s\n' "\$0" "\$*" >>"\${TOOL_CALLS:?}"
exit "\${LINT_EXIT:-0}"
STUB
  chmod +x "${path}"
}

@test "install: an archive that differs from its pinned sha256 stops the step before the tool is installed" {
  local name file step dir installed
  while IFS='|' read -r name file step; do
    dir="${BATS_TEST_TMPDIR:?}/${name}"
    mkdir -p "${dir}/runner-temp" "${dir}/fixture"
    : >"${dir}/github-env"
    get_step_run_body "${file}" "${step}" >"${dir}/install.sh"
    _create_curl_stub "${dir}/stub-bin"
    run env PATH="${dir}/stub-bin:${PATH}" FIXTURE_DIR="${dir}/fixture" \
      RUNNER_TEMP="${dir}/runner-temp" GITHUB_ENV="${dir}/github-env" bash "${dir}/install.sh" </dev/null
    [[ "${status}" -ne 0 && "${output}" == *FAILED* ]] || {
      echo "${name}: the step did not stop at the sha256 check (exit ${status})"
      echo "${output}"
      return 1
    }
    installed="$(find "${dir}/runner-temp" -type f -name "${name}")"
    [[ -z "${installed}" && ! -s "${dir}/github-env" ]] || {
      echo "${name}: installed or exported from an unverified archive: ${installed}"
      cat "${dir}/github-env"
      return 1
    }
  done <<EOF
actionlint|${CI_YML}|actionlint-install
shellcheck|${SHELLCHECK_YML}|shellcheck-install
EOF
}

@test "lint: actionlint runs with the installed shellcheck, the log shows its version, and a finding fails the step" {
  local body="${BATS_TEST_TMPDIR:?}/lint.sh" lint_bin="${BATS_TEST_TMPDIR:?}/lint-bin"
  local path_bin="${BATS_TEST_TMPDIR:?}/path-bin" calls="${BATS_TEST_TMPDIR:?}/tool-calls"
  get_step_run_body "${CI_YML}" lint >"${body}"
  _create_tool_stub "${lint_bin}/shellcheck" 'version: 0.0.0-installed'
  _create_tool_stub "${lint_bin}/actionlint" '0.0.0-installed'
  _create_tool_stub "${path_bin}/shellcheck" 'version: 0.0.0-from-path'
  _create_tool_stub "${path_bin}/actionlint" '0.0.0-from-path'
  local name lint_exit want_status
  while IFS='|' read -r name lint_exit want_status; do
    : >"${calls}"
    run env PATH="${path_bin}:${PATH}" ACTIONLINT_BIN="${lint_bin}/actionlint" \
      SHELLCHECK_BIN="${lint_bin}/shellcheck" TOOL_CALLS="${calls}" LINT_EXIT="${lint_exit}" bash "${body}" </dev/null
    [[ "${status}" -eq "${want_status}" ]] || {
      echo "${name}: exit ${status}, want ${want_status}"
      echo "${output}"
      return 1
    }
    [[ "${output}" == *'version: 0.0.0-installed'* && "${output}" != *'0.0.0-from-path'* ]] || {
      echo "${name}: the log does not show the installed shellcheck version alone"
      echo "${output}"
      return 1
    }
    grep -qF -- "${lint_bin}/actionlint -shellcheck=${lint_bin}/shellcheck" "${calls}" || {
      echo "${name}: the installed actionlint was not pointed at the installed shellcheck; calls:"
      cat "${calls}"
      return 1
    }
  done <<'EOF'
a clean lint passes|0|0
a lint finding fails the step|1|1
EOF
}

@test "composite lint: every run body of every tracked composite action is shellchecked in its step's shell by the installed shellcheck" {
  local body="${BATS_TEST_TMPDIR:?}/lint-composite.sh" lint_bin="${BATS_TEST_TMPDIR:?}/lint-bin"
  local path_bin="${BATS_TEST_TMPDIR:?}/path-bin" real_shellcheck
  real_shellcheck="$(command -v shellcheck)" || {
    echo "shellcheck is not on PATH"
    return 1
  }
  get_step_run_body "${CI_YML}" lint-composite >"${body}"
  mkdir -p "${lint_bin}" "${path_bin}"
  ln -s "${real_shellcheck}" "${lint_bin}/shellcheck"
  # A PATH shellcheck that passes everything → a finding row goes green if the step uses it.
  printf '#!/bin/sh\nexit 0\n' >"${path_bin}/shellcheck"
  chmod +x "${path_bin}/shellcheck"
  local row=0 name path want_status want_text steps repo
  while IFS=';' read -r name path want_status want_text steps; do
    row=$((row + 1))
    repo="${BATS_TEST_TMPDIR}/repo-${row}"
    mkdir -p "${repo}/scripts/test" "${repo}/${path%/*}" "${repo}-runner-temp"
    cp "${BATS_TEST_DIRNAME}/ci-workflow.bash" "${repo}/scripts/test/"
    printf 'name: fixture\ndescription: fixture\nruns:\n  using: composite\n  steps:\n%b\n' \
      "${steps}" >"${repo}/${path}"
    git -C "${repo}" init -q
    git -C "${repo}" add -- "${path}"
    # shellcheck disable=SC2016  # the inner script expands its own arguments
    run env PATH="${path_bin}:${PATH}" SHELLCHECK_BIN="${lint_bin}/shellcheck" RUNNER_TEMP="${repo}-runner-temp" \
      bash -c 'cd -- "$1" && exec bash "$2"' _ "${repo}" "${body}" </dev/null
    [[ "${status}" -eq "${want_status}" && "${output}" == *"${want_text}"* ]] || {
      echo "${name}: exit ${status}, want ${want_status} with: ${want_text}"
      echo "${output}"
      return 1
    }
  done <<'EOF'
a clean body passes;.github/actions/harbor/action.yml;0;run bodies checked: 1;    - name: harbor\n      shell: bash\n      run: |\n        echo "$1"
a composite with no run step passes;.github/actions/harbor/action.yml;0;run bodies checked: 0;    - uses: ./.github/actions/meadow
a finding in a step with no id fails;.github/actions/meadow/action.yml;1;SC2086;    - name: meadow\n      shell: bash\n      run: |\n        echo $1
a finding in a body whose shell key follows it fails;.github/actions/meadow/action.yml;1;SC2086;    - run: |\n        echo $1\n      shell: bash
a finding in the first of two steps fails;.github/actions/meadow/action.yml;1;SC2086;    - shell: bash\n      run: |\n        echo $1\n    - shell: bash\n      run: |\n        echo "$1"
a composite outside .github/actions fails on its finding;tools/quartz/action.yml;1;SC2086;    - shell: bash\n      run: |\n        echo $1
an sh step is checked as sh;.github/actions/lumen/action.yml;1;SC3010;    - shell: sh\n      run: |\n        [[ -n "$1" ]] && echo ok
a run key without a block body fails;.github/actions/lumen/action.yml;1;not a block scalar;    - shell: bash\n      run: echo "$1"
a run step without a plain shell name fails;.github/actions/lumen/action.yml;1;no plain shell;    - run: |\n        echo "$1"
EOF
}

@test "test-bash delete-target lint: the step runs the installed shellcheck, never one on PATH, and its finding fails the step" {
  local body="${BATS_TEST_TMPDIR:?}/sc2115.sh" lint_bin="${BATS_TEST_TMPDIR:?}/lint-bin"
  local path_bin="${BATS_TEST_TMPDIR:?}/path-bin" calls="${BATS_TEST_TMPDIR:?}/tool-calls"
  local repo="${BATS_TEST_TMPDIR:?}/repo"
  get_step_run_body "${CI_YML}" sc2115 >"${body}"
  _create_tool_stub "${lint_bin}/shellcheck" 'version: 0.0.0-installed'
  _create_tool_stub "${path_bin}/shellcheck" 'version: 0.0.0-from-path'
  mkdir -p "${repo}"
  printf '#!/usr/bin/env bash\necho harbor\n' >"${repo}/meadow.sh"
  git -C "${repo}" init -q
  git -C "${repo}" add -- meadow.sh
  local name lint_exit want_status
  while IFS='|' read -r name lint_exit want_status; do
    : >"${calls}"
    # shellcheck disable=SC2016  # the inner script expands its own arguments
    run env PATH="${path_bin}:${PATH}" SHELLCHECK_BIN="${lint_bin}/shellcheck" TOOL_CALLS="${calls}" \
      LINT_EXIT="${lint_exit}" bash -ec 'cd -- "$1" && bash -e "$2"' _ "${repo}" "${body}" </dev/null
    [[ "${status}" -eq "${want_status}" ]] || {
      echo "${name}: exit ${status}, want ${want_status}"
      echo "${output}"
      return 1
    }
    [[ "${output}" == *'version: 0.0.0-installed'* && "${output}" != *'0.0.0-from-path'* ]] || {
      echo "${name}: the log does not show the installed shellcheck version alone"
      echo "${output}"
      return 1
    }
    [[ "$(cat "${calls}")" == "${lint_bin}/shellcheck --include=SC2115 meadow.sh" ]] || {
      echo "${name}: the installed shellcheck did not lint the tracked file alone; calls:"
      cat "${calls}"
      return 1
    }
  done <<'EOF'
a clean file passes|0|0
a finding fails the step|1|1
EOF
}
