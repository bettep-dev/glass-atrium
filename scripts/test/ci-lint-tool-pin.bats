#!/usr/bin/env bats
# ci-lint-tool-pin.bats — the gate-lint job's actionlint and shellcheck come only from archives
# matching pinned sha256 digests, and the lint runs that installed shellcheck, never one on PATH.
# Runs the job's real step bodies against stub tools; repo-only, like ci-change-filter-coverage.
#
# Run via: bats scripts/test/ci-lint-tool-pin.bats
# Requires: bats >= 1.5.0, bash 3.2+, sha256sum, tar with gzip + xz

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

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

@test "install: an archive that differs from its pinned sha256 stops the step before any tool is installed" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  local body="${BATS_TEST_TMPDIR:?}/install.sh" runner_temp="${BATS_TEST_TMPDIR:?}/runner-temp"
  local github_env="${BATS_TEST_TMPDIR:?}/github-env" fixture_dir="${BATS_TEST_TMPDIR:?}/fixture"
  get_step_run_body "${CI_YML}" lint-tools >"${body}"
  [[ -s "${body}" ]] || {
    printf 'no run body for the lint tool install step (id: lint-tools) in %s\n' "${CI_YML}" >&2
    return 1
  }
  mkdir -p "${runner_temp}" "${fixture_dir}"
  : >"${github_env}"
  _create_curl_stub "${BATS_TEST_TMPDIR}/stub-bin"
  run env PATH="${BATS_TEST_TMPDIR}/stub-bin:${PATH}" FIXTURE_DIR="${fixture_dir}" \
    RUNNER_TEMP="${runner_temp}" GITHUB_ENV="${github_env}" bash "${body}" </dev/null
  [[ "${status}" -ne 0 ]] || {
    echo "the step accepted archives whose digests match no pin"
    echo "${output}"
    return 1
  }
  [[ "${output}" == *FAILED* ]] || {
    echo "the step failed before any sha256 check ran"
    echo "${output}"
    return 1
  }
  local installed
  installed="$(find "${runner_temp}" -type f \( -name actionlint -o -name shellcheck \))"
  [[ -z "${installed}" ]] || {
    echo "a tool was extracted from an unverified archive:"
    echo "${installed}"
    return 1
  }
  [[ ! -s "${github_env}" ]] || {
    echo "the step exported a tool directory after a failed check:"
    cat "${github_env}"
    return 1
  }
}

@test "lint: actionlint runs with the installed shellcheck, the log shows its version, and a finding fails the step" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  local body="${BATS_TEST_TMPDIR:?}/lint.sh" lint_bin="${BATS_TEST_TMPDIR:?}/lint-bin"
  local path_bin="${BATS_TEST_TMPDIR:?}/path-bin" calls="${BATS_TEST_TMPDIR:?}/tool-calls"
  get_step_run_body "${CI_YML}" lint >"${body}"
  [[ -s "${body}" ]] || {
    printf 'no run body for the lint step (id: lint) in %s\n' "${CI_YML}" >&2
    return 1
  }
  _create_tool_stub "${lint_bin}/shellcheck" 'version: 0.0.0-installed'
  _create_tool_stub "${lint_bin}/actionlint" '0.0.0-installed'
  _create_tool_stub "${path_bin}/shellcheck" 'version: 0.0.0-from-path'
  _create_tool_stub "${path_bin}/actionlint" '0.0.0-from-path'
  local name lint_exit want_status
  while IFS='|' read -r name lint_exit want_status; do
    : >"${calls}"
    run env PATH="${path_bin}:${PATH}" LINT_BIN_DIR="${lint_bin}" TOOL_CALLS="${calls}" \
      LINT_EXIT="${lint_exit}" bash "${body}" </dev/null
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
