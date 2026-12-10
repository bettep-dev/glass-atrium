#!/usr/bin/env bats
# ci-python-deps-source.bats — the test-python job installs its python packages from
# requirements.txt alone, so CI carries no second hand-written copy of the package names or pins.
# Runs the job's real install step body against a pip stub; repo-only, like ci-lint-tool-pin.
#
# Run via: bats scripts/test/ci-python-deps-source.bats
# Requires: bats >= 1.5.0, bash 3.2+

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

# Requirement lines of a pip requirements file: comments and blank lines dropped.
_get_requirement_lines() {
  sed -e 's/[[:space:]]*#.*$//' -e '/^[[:space:]]*$/d' "$1"
}

# python3 stub modelling `python3 -m pip install`: writes each requirement it would install,
# one per line — the lines of every `-r <file>` plus each bare argument — to INSTALLED.
_create_pip_stub() {
  local bin_dir="$1"
  mkdir -p "${bin_dir}"
  cat >"${bin_dir}/python3" <<'STUB'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$*" == '-m pip install '* ]] || { printf 'not a pip install: %s\n' "$*" >&2; exit 2; }
shift 3
while (($#)); do
  case "$1" in
    -r | --requirement)
      sed -e 's/[[:space:]]*#.*$//' -e '/^[[:space:]]*$/d' "$2" >>"${INSTALLED:?}"
      shift 2
      ;;
    -*) shift ;;
    *) printf '%s\n' "$1" >>"${INSTALLED:?}"; shift ;;
  esac
done
STUB
  chmod +x "${bin_dir}/python3"
}

# Runs the python-deps step body from the repository root with the pip stub first on PATH.
_run_install_step() {
  local body="${BATS_TEST_TMPDIR:?}/install.sh"
  get_step_run_body "${CI_YML}" python-deps >"${body}"
  [[ -s "${body}" ]] || {
    printf 'no run body for the python package install step (id: python-deps) in %s\n' "${CI_YML}" >&2
    return 1
  }
  _create_pip_stub "${BATS_TEST_TMPDIR}/stub-bin"
  : >"${BATS_TEST_TMPDIR}/installed"
  cd -- "${GA}" || return 1
  run env PATH="${BATS_TEST_TMPDIR}/stub-bin:${PATH}" INSTALLED="${BATS_TEST_TMPDIR}/installed" \
    bash "${body}" </dev/null
  [[ "${status}" -eq 0 ]] || {
    echo "install step exit ${status}"
    echo "${output}"
    return 1
  }
}

@test "install: the test-python step installs exactly the requirement lines of requirements.txt" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  _run_install_step
  local declared installed
  declared="$(_get_requirement_lines "${GA}/requirements.txt")"
  declared="$(sort <<<"${declared}")"
  installed="$(sort "${BATS_TEST_TMPDIR}/installed")"
  [[ -n "${declared}" && "${installed}" == "${declared}" ]] || {
    printf 'installed:\n%s\ndeclared (requirements.txt):\n%s\n' "${installed}" "${declared}"
    return 1
  }
}

@test "install: every requirement the test-python step installs is an exact version pin" {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows/ci.yml is a manifest non-member, absent from a consumer install"
  _run_install_step
  local unpinned
  unpinned="$(grep -vE '^[A-Za-z0-9][A-Za-z0-9._-]*==[0-9][A-Za-z0-9.]*$' "${BATS_TEST_TMPDIR}/installed" || true)"
  [[ -s "${BATS_TEST_TMPDIR}/installed" && -z "${unpinned}" ]] || {
    printf 'installed requirements without an exact == pin (a CI run could float):\n%s\n' "${unpinned}"
    cat "${BATS_TEST_TMPDIR}/installed"
    return 1
  }
}
