#!/usr/bin/env bats
# shellcheck disable=SC2154  # bats injects BATS_TEST_DIRNAME, status and output
# shell-system-bash-parse.bats — scripts/check-shell-parse.sh: every tracked shell file parses under
# the system bash. On a stock Mac that is bash 3.2, whose parser rejects text a newer bash accepts, so
# a clean sweep of the repo's own tree under any other version still reads "not run" for 3.2; the
# macOS leg of the CI install job runs the same script.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CHECK="${GA}/scripts/check-shell-parse.sh"
CI_YML="${GA}/.github/workflows/ci.yml"
# shellcheck source-path=SCRIPTDIR source=ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"

# Makes git repo $1 tracking one shell file that parses.
make_repo() {
  mkdir -p "$1"
  git -C "$1" init -q -b main
  printf '#!/usr/bin/env bash\necho ok\n' >"$1/good.sh"
  git -C "$1" add good.sh
}

# An install has no index of its own and no .github → the rows that read either are skipped there.
skip_unless_checkout() {
  local top=""
  # GA's own toplevel, never BATS_TEST_DIRNAME's → an install's test roots are their own repos
  top="$(git -C "${GA}" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "${top}" -ef "${GA}" ]] || skip "not run: not a repo checkout root: ${GA}"
}

@test "every tracked shell file parses under /bin/bash, which is bash 3.2 on macOS" {
  local version=""
  # shellcheck disable=SC2016  # /bin/bash expands its own version
  version="$(/bin/bash -c 'printf "%s.%s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"' 2>/dev/null || true)"
  [[ -n "${version}" ]] || skip "not run: no /bin/bash on this host"
  skip_unless_checkout
  run "${CHECK}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  [[ "${version}" == "3.2" ]] || skip "not run under 3.2: ${output}"
}

@test "a tracked file bash reads fails the check when it does not parse, any other file does not" {
  local name="" path="" first="" is_tracked="" want="" repo=""
  while IFS='|' read -r name path first is_tracked want; do
    repo="${BATS_TEST_TMPDIR}/${name// /-}"
    make_repo "${repo}"
    mkdir -p "$(dirname -- "${repo}/${path}")"
    printf '%s\nif then\n' "${first}" >"${repo}/${path}"
    [[ "${is_tracked}" == no ]] || git -C "${repo}" add -- "${path}"
    run "${CHECK}" "${repo}"
    [[ "${status}" -eq "${want}" ]] || {
      echo "${name}: exit ${status}, want ${want}"
      echo "${output}"
      return 1
    }
    [[ "${want}" -eq 0 || "${output}" == *"not parsed by /bin/bash"*": ${path}"* ]] || {
      echo "${name}: ${path} is not named"
      echo "${output}"
      return 1
    }
  done <<'ROWS'
root script|install.sh|#!/usr/bin/env bash|yes|1
sourced library|hooks/lib/a b.sh|# library|yes|1
bash helper|scripts/test/helper.bash|# helper|yes|1
extensionless launcher|glass-atrium|#!/usr/bin/env bash|yes|1
extensionless python|tool|#!/usr/bin/env python3|yes|0
bats suite|test/x.bats|#!/usr/bin/env bats|yes|0
untracked script|scratch.sh|#!/usr/bin/env bash|no|0
ROWS
}

@test "a root with no shell file to read gives no verdict instead of a pass" {
  local empty="${BATS_TEST_TMPDIR}/empty" plain="${BATS_TEST_TMPDIR}/plain" root=""
  mkdir -p "${empty}" "${plain}"
  git -C "${empty}" init -q -b main
  for root in "${empty}" "${plain}"; do
    GIT_CEILING_DIRECTORIES="${BATS_TEST_TMPDIR}" run "${CHECK}" "${root}"
    [[ "${status}" -eq 3 ]] || {
      echo "${root##*/}: exit ${status}, want 3"
      echo "${output}"
      return 1
    }
  done
}

@test "the CI step fails on a checkout holding a shell file that does not parse" {
  skip_unless_checkout
  local body="${BATS_TEST_TMPDIR}/step.sh" repo="${BATS_TEST_TMPDIR}/repo"
  get_step_run_body "${CI_YML}" shell-parse >"${body}"
  make_repo "${repo}"
  mkdir -p "${repo}/scripts/lib"
  cp "${CHECK}" "${repo}/scripts/"
  cp "${GA}/scripts/lib/tracked-paths.sh" "${repo}/scripts/lib/"
  cd "${repo}"
  run bash -e "${body}"
  [[ "${status}" -eq 0 ]] || {
    echo "a checkout that parses: exit ${status}"
    echo "${output}"
    return 1
  }
  printf 'if then\n' >"${repo}/broken.sh"
  git -C "${repo}" add broken.sh
  run bash -e "${body}"
  [[ "${status}" -eq 1 && "${output}" == *broken.sh* ]] || {
    echo "a checkout that does not parse: exit ${status}"
    echo "${output}"
    return 1
  }
}
