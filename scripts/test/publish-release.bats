#!/usr/bin/env bats
# publish-release.sh suite — pins the release-consistency gate (finding #17):
# cmd_publish MUST fail-closed (exit 7) before building the bundle when the local
# publish path is inconsistent, because build_assets tars the WORKING TREE — so the
# released bytes must already exist in a commit AND the release tag must equal
# v<manifest.version> (mirrors release.yml's tag-assert). Covered:
#   * clean tree + matching tag  -> dry-run succeeds (exit 0)
#   * dirty tree (unstaged)      -> exit 7 before any asset is built
#   * dirty tree (staged only)   -> exit 7
#   * --tag != v<version>        -> exit 7
#   * the existing generate-manifest --check gate is preserved (runs first)
#   * install.sh is staged beside the manifest and bundle, and named in the upload
# Hermetic: per-test standalone git repo under a pwd -P temp root, with COPIES of the
# real scripts at <sandbox>/scripts/ so their BASH_SOURCE-derived GA_ROOT resolves to
# the sandbox, never the live ~/.glass-atrium tree. A gh stub satisfies the publish
# preflight without touching the network (the gate fires before any gh invocation).
# Repo checkout only: an install never ships publish-release.sh, so any copy there is skipped, not tested.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_PUBLISH="${GA}/scripts/publish-release.sh"
REAL_GENMAN="${GA}/scripts/generate-manifest.sh"
REAL_CONFIG="${GA}/scripts/lib/atrium-config.sh"
# generate-manifest.sh sources the spine for the retired-map family bar, so the
# --check gate this suite exercises needs the library present in the sandbox.
REAL_SPINE="${GA}/scripts/lib/apply-spine.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  local top=""
  # GA's own toplevel, never BATS_TEST_DIRNAME's → an install's scripts/test/ is its own repo
  top="$(git -C "${GA}" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "${top}" -ef "${GA}" ]] \
    || skip "not a repo checkout root: ${GA} — generate-manifest.sh EXCLUDE_RE keeps publish-release.sh out of every install"
  [[ -f "${REAL_PUBLISH}" ]] || skip "publish-release.sh not found: ${REAL_PUBLISH}"
  [[ -f "${REAL_GENMAN}" ]] || skip "generate-manifest.sh not found: ${REAL_GENMAN}"
  [[ -f "${REAL_CONFIG}" ]] || skip "atrium-config.sh not found: ${REAL_CONFIG}"
  [[ -f "${REAL_SPINE}" ]] || skip "apply-spine.sh not found: ${REAL_SPINE}"

  # pwd -P resolves /var -> /private/var so GA_ROOT (pwd -P inside the script)
  # matches the paths the test computes.
  WORK="$(ga_mktemp_dir_resolved -t pubrel-bats.XXXXXX)"
  SCRIPT="${WORK}/scripts/publish-release.sh"
  MANIFEST="${WORK}/manifest.json"
  OUT="${WORK}/relout"

  mkdir -p "${WORK}/scripts/lib" "${WORK}/agents"
  cp "${REAL_PUBLISH}" "${SCRIPT}"
  cp "${REAL_GENMAN}" "${WORK}/scripts/generate-manifest.sh"
  cp "${REAL_CONFIG}" "${WORK}/scripts/lib/atrium-config.sh"
  cp "${REAL_SPINE}" "${WORK}/scripts/lib/apply-spine.sh"
  cp "${REAL_SPINE%/*}/path-guard.sh" "${WORK}/scripts/lib/path-guard.sh"
  cp "${REAL_SPINE%/*}/tracked-paths.sh" "${WORK}/scripts/lib/tracked-paths.sh"

  # An in-scope tracked file (feeds the manifest) + an out-of-scope tracked file
  # (root, absent from generate-manifest SCOPE_PATHS) used to dirty the tree
  # WITHOUT perturbing the --check gate.
  printf '# agent alpha\n' >"${WORK}/agents/alpha.md"
  printf 'release notes scratch\n' >"${WORK}/notes.txt"
  # The repo-root bootstrap every release carries as an asset (outside SCOPE_PATHS too).
  printf '#!/usr/bin/env bash\necho sandbox installer\n' >"${WORK}/install.sh"

  # Seed the minimal manifest the generator refuses to regenerate without
  # (files/hashes start empty, then get stamped).
  printf '{"files":[],"hashes":{}}\n' \
    >"${MANIFEST}"

  git -C "${WORK}" init -q
  git -C "${WORK}" config user.email bats@test.local
  git -C "${WORK}" config user.name bats
  git -C "${WORK}" add -A
  git -C "${WORK}" commit -qm init

  # Stamp a real manifest (version + files + per-file hashes), then commit it so
  # the tree is CLEAN and generate-manifest --check passes.
  run "${WORK}/scripts/generate-manifest.sh"
  [[ "${status}" -eq 0 ]] || {
    echo "manifest seed failed: ${output}" >&2
    return 1
  }
  git -C "${WORK}" add manifest.json
  git -C "${WORK}" commit -qm manifest

  MANIFEST_VERSION="$(jq -r '.version' "${MANIFEST}")"
  [[ -n "${MANIFEST_VERSION}" && "${MANIFEST_VERSION}" != "null" ]] || return 1

  # A no-op gh stub so `command -v gh` passes; the consistency gate fires before
  # any gh call, and dry-run never invokes gh — the stub is presence-only.
  STUBBIN="${WORK}/stubbin"
  mkdir -p "${STUBBIN}"
  printf '#!/usr/bin/env bash\nexit 0\n' >"${STUBBIN}/gh"
  chmod +x "${STUBBIN}/gh"

  export PATH="${STUBBIN}:${PATH}"
  export ATRIUM_RELEASE_REPO="acme/atrium"
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

@test "publish: clean tree + matching tag -> dry-run succeeds (exit 0)" {
  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"DRY RUN"* ]] || return 1
  # The staged bundle IS built on the happy path (gate passed).
  [[ -f "${OUT}/glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz" ]] || return 1
}

@test "publish: install.sh is staged byte-identical and named in the upload command" {
  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  cmp -s "${WORK}/install.sh" "${OUT}/install.sh" || return 1
  # The out dir holds exactly the three release assets.
  local staged
  staged="$(cd -- "${OUT}" && ls | LC_ALL=C sort | paste -sd' ' -)"
  [[ "${staged}" == "glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz install.sh manifest.json" ]] \
    || { echo "staged: ${staged}"; return 1; }
  [[ "${output}" == *"gh release create v${MANIFEST_VERSION} "*" ${OUT}/manifest.json ${OUT}/glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz ${OUT}/install.sh" ]] \
    || { echo "${output}"; return 1; }
}

@test "publish --replace-assets: the dry run names install.sh with the other two assets" {
  run "${SCRIPT}" publish --replace-assets --out "${OUT}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"--clobber ${OUT}/manifest.json ${OUT}/glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz ${OUT}/install.sh" ]] \
    || { echo "${output}"; return 1; }
}

@test "build: a tree without install.sh is refused (exit 3) before any asset is staged" {
  git -C "${WORK}" rm -q install.sh
  git -C "${WORK}" commit -qm 'drop the installer'

  run "${SCRIPT}" build --out "${OUT}"
  [[ "${status}" -eq 3 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"installer not found"* ]] || return 1
  [[ ! -e "${OUT}" ]] || return 1
}

@test "publish: dirty working tree (unstaged) -> consistency gate exit 7" {
  # Modify an out-of-scope tracked file so generate-manifest --check still passes
  # but the git work tree is dirty.
  printf 'uncommitted change\n' >>"${WORK}/notes.txt"

  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 7 ]] || return 1
  [[ "${output}" == *"working tree dirty"* ]] || return 1
  # Fail-closed BEFORE building any asset.
  [[ ! -e "${OUT}/glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz" ]] || return 1
}

@test "publish: dirty working tree (staged only) -> consistency gate exit 7" {
  printf 'staged change\n' >>"${WORK}/notes.txt"
  git -C "${WORK}" add notes.txt

  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 7 ]] || return 1
  [[ "${output}" == *"working tree dirty"* ]] || return 1
}

@test "publish: --tag != v<manifest.version> -> consistency gate exit 7" {
  run "${SCRIPT}" publish --out "${OUT}" --tag "v0.0.0-nope"
  [[ "${status}" -eq 7 ]] || return 1
  [[ "${output}" == *"v0.0.0-nope != v${MANIFEST_VERSION}"* ]] || return 1
}

@test "publish: stale manifest still fails the preserved --check gate (exit 4) before the consistency gate" {
  # Modify an IN-SCOPE tracked file without regenerating: generate-manifest --check
  # detects the hash drift and exits 4 — proving the existing gate runs first and
  # the new gate did not displace it.
  printf 'drifted content\n' >>"${WORK}/agents/alpha.md"

  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 4 ]] || return 1
  [[ "${output}" == *"manifest --check FAILED — regenerate with scripts/generate-manifest.sh"* ]] || return 1
}

@test "publish: a manifest check that cannot answer is refused (exit 4) without the regenerate advice" {
  printf '#!/usr/bin/env bash\nexit 6\n' >"${WORK}/scripts/generate-manifest.sh"

  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 4 ]] || return 1
  [[ "${output}" == *"manifest --check could not answer (exit 6)"* ]] || return 1
  [[ "${output}" != *"regenerate with"* ]] || return 1
}

@test "publish: a manifest without the retired key fails verify_manifest (exit 4)" {
  # The always-emit rule is what lets a release consumer assert the key rather than
  # branch on its absence, so a manifest missing it is not publishable. The gate is
  # the same --check verify_manifest already runs — no second assertion path.
  jq 'del(.retired)' "${MANIFEST}" >"${MANIFEST}.tmp"
  mv -f "${MANIFEST}.tmp" "${MANIFEST}"
  git -C "${WORK}" add manifest.json
  git -C "${WORK}" commit -qm 'drop retired key'

  run "${SCRIPT}" publish --out "${OUT}"
  [[ "${status}" -eq 4 ]] || return 1
  [[ "${output}" == *"RETIRED key ABSENT"* ]] || return 1
  [[ "${output}" == *"manifest --check FAILED — the retired record is damaged"*"--carry-forward FILE"* ]] || return 1
  [[ "${output}" != *"regenerate with"* ]] || return 1
  [[ ! -e "${OUT}/glass-atrium-bundle-${MANIFEST_VERSION}.tar.gz" ]] || return 1
}
