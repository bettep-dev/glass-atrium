#!/usr/bin/env bats
# ci-manifest-release.bats — manifest.json is built at release time, not required current on every
# PR. Runs the real `run:` bodies of the workflow steps that carry that policy against a sandbox
# repo holding a copy of the generator: gate-doctor reports drift as a warning and stays green,
# the jobs that read the manifest regenerate it in the workspace, and the release job regenerates
# it from the tagged tree carrying forward the last published asset, then verifies it.
# The release rows also hold the asset set together: what the build stages, what the provenance
# step attests and what the Release uploads are the same three files, install.sh among them, and
# the READMEs point the one-line install at that asset.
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
  WORK="$(ga_mktemp_dir_resolved -t ci-manifest-release.XXXXXX)"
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
  "release create") exit 0 ;;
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

# Add the release builder and a repo-root install.sh to the sandbox repo, then commit a current
# manifest, so the release job's build step runs for real. Sets VERSION (the manifest version).
add_release_builder() {
  cp "${GA}/scripts/publish-release.sh" "${REPO}/scripts/"
  cp "${GA}/scripts/lib/atrium-config.sh" "${REPO}/scripts/lib/"
  printf '#!/usr/bin/env bash\necho sandbox installer\n' >"${REPO}/install.sh"
  git -C "${REPO}" add -A
  git -C "${REPO}" commit -qm release-builder
  "${REPO}/scripts/generate-manifest.sh" >/dev/null || return 1
  git -C "${REPO}" commit -qam manifest-with-builder
  VERSION="$(jq -r '.version' "${REPO}/manifest.json")"
}

# One name per line: the files in the release staging dir.
get_staged_assets() {
  (cd -- "${WORK}/runner/release" && ls) | LC_ALL=C sort
}

# One name per line: the provenance step's subject-path entries, the bundle glob resolved to <version>.
get_attested_assets() {
  awk -v version="$1" '
    in_subjects {
      match($0, /^[[:space:]]*/)
      if ($0 !~ /^[[:space:]]*$/ && RLENGTH <= key_indent) exit
      if (NF == 0) next
      name = $NF
      sub(/^.*\//, "", name)
      sub(/\*/, version, name)
      print name
      next
    }
    /^[[:space:]]*subject-path:[[:space:]]*\|[[:space:]]*$/ {
      match($0, /^[[:space:]]*/); key_indent = RLENGTH; in_subjects = 1
    }
  ' "${RELEASE_YML}" | LC_ALL=C sort
}

# One name per line: the asset files the recorded `gh release create` call was given.
get_uploaded_assets() {
  grep -F "release create" "${GH_LOG}" | tr ' ' '\n' \
    | sed -n "s|^${WORK}/runner/release/||p" | LC_ALL=C sort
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

@test "release: install.sh is staged from the tagged tree, attested and uploaded with the manifest and bundle" {
  write_gh_stub
  add_release_builder
  local want staged attested uploaded
  want="$(printf '%s\n' "glass-atrium-bundle-${VERSION}.tar.gz" install.sh manifest.json)"

  run_step "${RELEASE_YML}" build-assets
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  staged="$(get_staged_assets)"
  [[ "${staged}" == "${want}" ]] || { echo "staged: ${staged}"; return 1; }
  cmp -s "${REPO}/install.sh" "${WORK}/runner/release/install.sh" || return 1

  run_step "${RELEASE_YML}" verify-installer
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }

  attested="$(get_attested_assets "${VERSION}")"
  [[ "${attested}" == "${want}" ]] || { echo "attested: ${attested}"; return 1; }

  GITHUB_REF_NAME="v${VERSION}" run_step "${RELEASE_YML}" create-release
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  uploaded="$(get_uploaded_assets)"
  [[ "${uploaded}" == "${want}" ]] || { echo "uploaded: ${uploaded}"; cat "${GH_LOG}"; return 1; }
}

@test "release: a staged install.sh that is not the tagged commit's stops the job" {
  add_release_builder
  run_step "${RELEASE_YML}" build-assets
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  printf 'echo edited after staging\n' >>"${WORK}/runner/release/install.sh"
  run_step "${RELEASE_YML}" verify-installer
  [[ "${status}" -eq 1 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"FATAL: the staged install.sh differs"* ]] || { echo "${output}"; return 1; }
}

@test "the documented one-line install fetches install.sh from the latest release" {
  local slug want readme
  # The repo the installer installs from by default is the repo the command must name.
  slug="$(sed -n 's/^readonly GA_RELEASE_REPO_DEFAULT="\(.*\)"$/\1/p' "${GA}/install.sh")"
  [[ -n "${slug}" ]] || { echo "install.sh carries no GA_RELEASE_REPO_DEFAULT"; return 1; }
  want="curl -fsSL https://github.com/${slug}/releases/latest/download/install.sh | bash"
  for readme in README.md README.ko.md README.ja.md README.zh.md; do
    grep -qxF "${want}" "${GA}/${readme}" || { echo "${readme}: no line '${want}'"; return 1; }
    ! grep -qE '(raw/[^/ ]+|raw\.githubusercontent\.com/[^ ]+)/install\.sh' "${GA}/${readme}" \
      || { echo "${readme}: still names a branch copy of install.sh"; return 1; }
  done
  # The installer's own usage line and the verification instructions name the same asset.
  grep -qxF "#   ${want}" "${GA}/install.sh" || { echo "install.sh: usage line differs from '${want}'"; return 1; }
  grep -qxF "gh attestation verify install.sh --repo ${slug} \\" "${GA}/SECURITY.md" \
    || { echo "SECURITY.md: no verify command for install.sh"; return 1; }
}

@test "every documented verify command names the release workflow and the tag, not the repository alone" {
  local slug workflow=".github/workflows/release.yml" commands tied
  slug="$(sed -n 's/^readonly GA_RELEASE_REPO_DEFAULT="\(.*\)"$/\1/p' "${GA}/install.sh")"
  [[ -n "${slug}" ]] || { echo "install.sh carries no GA_RELEASE_REPO_DEFAULT"; return 1; }
  # the workflow the commands name is the one that publishes, and it runs for a version tag
  [[ -f "${GA}/${workflow}" ]] || { echo "no ${workflow}"; return 1; }
  grep -qE '^ +tags: \["v\*"\]$' "${GA}/${workflow}" || { echo "${workflow} is not started by a v* tag"; return 1; }
  grep -qF 'attest-build-provenance' "${GA}/${workflow}" || { echo "${workflow} attests nothing"; return 1; }
  commands="$(grep -cE '^ *gh attestation verify ' "${GA}/SECURITY.md")"
  # shellcheck disable=SC2016  # the documented line carries the reader's own ${version}, unexpanded
  tied="$(sed -e 's/^ *//' -e 's/ &&$//' "${GA}/SECURITY.md" \
    | grep -cxF -- "--signer-workflow ${slug}/${workflow} --source-ref \"refs/tags/v"'${version}"')" || true
  [[ "${commands}" -ge 4 ]] || { echo "SECURITY.md shows ${commands} verify commands"; return 1; }
  [[ "${tied}" -eq "${commands}" ]] || { echo "${commands} verify commands, ${tied} of them name the workflow and the tag"; return 1; }
  # each command continues onto its flags line: none ends at the repository
  ! grep -qE "^ *gh attestation verify .* --repo ${slug}( &&)?\$" "${GA}/SECURITY.md" \
    || { echo "a verify command names the repository alone"; return 1; }
}

# Emits the body of the SECURITY.md code block that runs a downloaded install.sh.
get_checked_install_block() {
  awk '
    /^```/ { if (in_block && body ~ /bash install\.sh/) printf "%s", body; in_block = !in_block; body = ""; next }
    in_block { body = body $0 "\n" }
  ' "${GA}/SECURITY.md"
}

# curl serves install.sh from the published tag's own address alone; gh verifies install.sh against
# that tag alone, and GH_VERIFY_RC sets its verdict there.
write_checked_install_stubs() {
  cat >"${WORK}/bin/curl" <<'STUB'
#!/usr/bin/env bash
for arg; do url="${arg}"; done
[[ "${url}" == *"/releases/download/v${PUBLISHED:?}/install.sh" ]] || exit 22
printf 'echo INSTALLER-RAN\n' >install.sh
STUB
  cat >"${WORK}/bin/gh" <<'STUB'
#!/usr/bin/env bash
[[ "$1 $2 $3" == "attestation verify install.sh" && " $* " == *" --source-ref refs/tags/v${PUBLISHED:?} "* ]] || exit 1
exit "${GH_VERIFY_RC:?}"
STUB
  chmod +x "${WORK}/bin/curl" "${WORK}/bin/gh"
}

@test "the documented checked install reaches the installer only through a passing verify of the same release" {
  local block="${WORK}/block.sh" dir="${WORK}/download" published="9.8.7"
  local row name version_line verify_rc want ran
  get_checked_install_block >"${block}"
  [[ -s "${block}" ]] || { echo "SECURITY.md: no code block runs a downloaded install.sh"; return 1; }
  # an interactive shell skips a line it cannot parse and runs the next one
  bash -n "${block}" || { echo "the block as printed does not parse"; return 1; }
  write_checked_install_stubs
  local -a table=(
    "a passing verify|version=${published}|0|1"
    "a failing verify|version=${published}|1|0"
    # sed puts the matched line back for an &
    "a version left as printed, beside an older install.sh|&|0|0"
  )
  mkdir -p "${dir}"
  for row in "${table[@]}"; do
    IFS='|' read -r name version_line verify_rc want <<<"${row}"
    printf 'echo INSTALLER-RAN\n' >"${dir}/install.sh"
    sed "s/^version=.*/${version_line}/" "${block}" >"${WORK}/pasted.sh"
    ran="$(cd -- "${dir}" && PATH="${WORK}/bin:${PATH}" PUBLISHED="${published}" GH_VERIFY_RC="${verify_rc}" \
      bash "${WORK}/pasted.sh" 2>&1 | grep -cx INSTALLER-RAN)" || true
    [[ "${ran}" -eq "${want}" ]] || { echo "${name}: the installer ran ${ran} time(s), want ${want}"; return 1; }
  done
}
