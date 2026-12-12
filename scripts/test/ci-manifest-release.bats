#!/usr/bin/env bats
# ci-manifest-release.bats — manifest.json is built at release time, not required current on every
# PR. Runs the real `run:` bodies of the workflow steps that carry that policy against a sandbox
# repo holding a copy of the generator: gate-doctor reports drift as a warning and stays green,
# the jobs that read the manifest regenerate it in the workspace, and the release job regenerates
# it from the tagged tree carrying forward the last published asset, then verifies it.
# Repo-only, like the other ci-*.bats suites; `gh` is a stub, nothing reaches the network.
#
# Run via: bats scripts/test/ci-manifest-release.bats
# Requires: bats >= 1.5.0, bash 3.2+, git, jq

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CI_YML="${GA}/.github/workflows/ci.yml"
RELEASE_YML="${GA}/.github/workflows/release.yml"
# shellcheck source=scripts/test/ci-workflow.bash
source "${BATS_TEST_DIRNAME}/ci-workflow.bash"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  git -C "${GA}" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || skip "Repo-only: .github/workflows is a manifest non-member, absent from a consumer install"
  [[ -f "${CI_YML}" && -f "${RELEASE_YML}" ]] || skip "workflow files absent"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  WORK="$(cd -- "$(mktemp -d -t ci-manifest-release.XXXXXX)" && pwd -P)"
  REPO="${WORK}/repo"
  mkdir -p "${REPO}/scripts/lib" "${REPO}/agents" "${REPO}/rules" "${WORK}/bin" "${WORK}/runner"
  cp "${GA}/scripts/generate-manifest.sh" "${REPO}/scripts/"
  local lib
  for lib in apply-spine.sh path-guard.sh tracked-paths.sh; do
    cp "${GA}/scripts/lib/${lib}" "${REPO}/scripts/lib/"
  done
  printf '# agent alpha\n' >"${REPO}/agents/alpha.md"
  printf '# rule beta\n' >"${REPO}/rules/beta.md"
  printf '{"files":[],"hashes":{}}\n' >"${REPO}/manifest.json"
  git -C "${REPO}" init -q
  git -C "${REPO}" config user.email bats@test.local
  git -C "${REPO}" config user.name bats
  git -C "${REPO}" add -A
  git -C "${REPO}" commit -qm init
  "${REPO}/scripts/generate-manifest.sh" >/dev/null
  git -C "${REPO}" commit -qam manifest
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# Run the dedented body of step <id> from <workflow> in the sandbox repo under the runner's
# default `bash -e`, with the Actions variables the release steps read.
run_step() {
  local body="${WORK}/step.sh"
  get_step_run_body "$1" "$2" >"${body}" || return 1
  run exec_step_body "${body}"
}

exec_step_body() {
  local sha
  sha="$(git -C "${REPO}" rev-parse HEAD)"
  cd -- "${REPO}" || return 1
  env PATH="${WORK}/bin:${PATH}" \
    RUNNER_TEMP="${WORK}/runner" GITHUB_ENV="${WORK}/github.env" \
    GITHUB_REPOSITORY="owner/repo" GITHUB_SHA="${sha}" \
    LAST_RELEASE_MANIFEST="${LAST_RELEASE_MANIFEST:-}" \
    bash -e "$1"
}

# Edit a shipped file without regenerating — the committed manifest now lags the tree.
make_manifest_lag() {
  printf '# agent alpha, edited\n' >"${REPO}/agents/alpha.md"
  git -C "${REPO}" commit -qam edit-alpha
}

# gh stub: `api .../releases/tags/<tag>` answers GH_API_MODE (count:<n> | 404 | error);
# `release download` copies GH_ASSET to --output. Records every call in GH_LOG.
write_gh_stub() {
  cat >"${WORK}/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${GH_LOG:?}"
case "$1 $2" in
  "api repos/owner/repo/releases/tags/"*)
    case "${GH_API_MODE:?}" in
      count:*) printf '%s\n' "${GH_API_MODE#count:}" ;;
      404) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      *) echo "gh: error connecting to api.github.com" >&2; exit 1 ;;
    esac
    ;;
  "release download")
    while (($#)); do
      if [[ "$1" == "--output" ]]; then cp -- "${GH_ASSET:?}" "$2"; exit 0; fi
      shift
    done
    exit 2
    ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
STUB
  chmod +x "${WORK}/bin/gh"
  export GH_LOG="${WORK}/gh.log"
  : >"${GH_LOG}"
}

# A tagged release whose published asset recorded rules/beta.md at a hash the committed copy
# never carried, then a commit that drops beta.md and edits alpha.md without regenerating.
# Sets GH_ASSET (the published manifest) and RELEASED (that beta.md hash).
make_release_history() {
  git -C "${REPO}" tag v0.0.1
  RELEASED="ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12"
  GH_ASSET="${WORK}/published-manifest.json"
  jq --arg h "${RELEASED}" '.hashes["rules/beta.md"] = $h' "${REPO}/manifest.json" >"${GH_ASSET}"
  export GH_ASSET
  git -C "${REPO}" rm -q rules/beta.md
  printf '# agent alpha, edited\n' >"${REPO}/agents/alpha.md"
  git -C "${REPO}" commit -qam drop-beta
}

@test "gate-doctor drift step: a current manifest passes with no annotation" {
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" != *"::warning"* ]] || return 1
}

@test "gate-doctor drift step: a lagging manifest stays green with a warning annotation" {
  make_manifest_lag
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::warning title=manifest.json not current::"* ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"HASH mismatches"* ]] || return 1
}

@test "gate-doctor drift step: a structurally invalid manifest fails the step" {
  jq 'del(.modes)' "${REPO}/manifest.json" >"${WORK}/m.json"
  mv -f "${WORK}/m.json" "${REPO}/manifest.json"
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -ne 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FAILED structural validation"* ]] || { echo "${output}"; return 1; }
}

@test "gate-doctor drift step: a check that cannot answer fails the step instead of warning" {
  if ga_guard_path "${REPO:-}"; then rm -rf -- "${REPO:?}/.git"; fi
  [[ ! -e "${REPO}/.git" ]] || return 1
  run_step "${CI_YML}" manifest-drift
  [[ "${status}" -eq 3 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::error title=manifest check unavailable::"* ]] || return 1
  [[ "${output}" != *"::warning"* ]] || return 1
}

@test "every job that reads or bundles the manifest regenerates it before use" {
  local jobs
  jobs="$(awk '/^  [A-Za-z0-9_-]+:[[:space:]]*$/ { job = $1; sub(/:$/, "", job) }
    $1 == "id:" && $2 == "manifest-regen" { print job }' "${CI_YML}" | LC_ALL=C sort | paste -sd' ' -)"
  [[ "${jobs}" == "test-bash test-install-macos test-python" ]] || { echo "jobs: ${jobs}"; return 1; }
}

@test "regenerate step: a lagging manifest is current afterwards" {
  make_manifest_lag
  run "${REPO}/scripts/generate-manifest.sh" --check
  [[ "${status}" -eq 1 ]] || return 1
  run_step "${CI_YML}" manifest-regen
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run "${REPO}/scripts/generate-manifest.sh" --check
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "release: the last release's asset is carried forward and the regenerated manifest verifies" {
  write_gh_stub
  make_release_history
  local committed_beta
  committed_beta="$(git -C "${REPO}" show v0.0.1:manifest.json | jq -r '.hashes["rules/beta.md"]')"

  GH_API_MODE=count:1 run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"ok: carrying forward the v0.0.1 release asset"* ]] || { echo "${output}"; return 1; }
  grep -qF "api repos/owner/repo/releases/tags/v0.0.1" "${GH_LOG}" || return 1
  LAST_RELEASE_MANIFEST="$(sed -n 's/^LAST_RELEASE_MANIFEST=//p' "${WORK}/github.env")"
  cmp -s "${LAST_RELEASE_MANIFEST}" "${GH_ASSET}" || return 1

  run_step "${RELEASE_YML}" regenerate-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::notice title=manifest.json regenerated::"* ]] || { echo "${output}"; return 1; }
  # the dropped rule is retired at the hash the committed copy carried AND the one consumers received
  jq -e --arg a "${committed_beta}" --arg b "${RELEASED}" \
    '.retired["rules/beta.md"] == ([$a, $b] | sort)' "${REPO}/manifest.json" >/dev/null \
    || { jq '.retired' "${REPO}/manifest.json"; return 1; }

  run_step "${RELEASE_YML}" verify-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}

@test "release: a tag with no Release falls back to its committed manifest with a warning" {
  write_gh_stub
  make_release_history
  GH_API_MODE=404 run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::warning title=no release manifest asset::"* ]] || { echo "${output}"; return 1; }
  ! grep -qF "release download" "${GH_LOG}" || return 1
  LAST_RELEASE_MANIFEST="$(sed -n 's/^LAST_RELEASE_MANIFEST=//p' "${WORK}/github.env")"
  cmp -s "${LAST_RELEASE_MANIFEST}" <(git -C "${REPO}" show v0.0.1:manifest.json) || return 1
}

@test "release: a Release without a manifest asset falls back to the committed copy" {
  write_gh_stub
  make_release_history
  GH_API_MODE=count:0 run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"::warning title=no release manifest asset::"* ]] || return 1
  ! grep -qF "release download" "${GH_LOG}" || return 1
}

@test "release: an unreadable Release stops the job instead of guessing the map" {
  write_gh_stub
  make_release_history
  GH_API_MODE=error run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FATAL: could not read the v0.0.1 release"* ]] || return 1
  [[ ! -s "${WORK}/github.env" ]] || return 1
}

@test "release: a first release regenerates and verifies with nothing to carry forward" {
  write_gh_stub
  make_manifest_lag
  run_step "${RELEASE_YML}" last-release-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"first release"* ]] || return 1
  [[ ! -s "${GH_LOG}" ]] || return 1
  run_step "${RELEASE_YML}" regenerate-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  run_step "${RELEASE_YML}" verify-manifest
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
}
