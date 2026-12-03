#!/usr/bin/env bats
# apply-spine.sh suite — pins the E3 safe-apply spine library contract:
# T13 spine_find_changed_files — hash-diff selection, excluding the agents markdown
# the E4 merge CLAIMS (top-level agents/<name>.md minus the charter), with the
# missing-locally → changed rule.
# T11 spine_stage_and_verify (per-file SHA-256 verify; loud-fail on a hash mismatch
# with ZERO install mutation) · spine_commit_staged (swap + rollback to pre-swap:
# existing files restored, newly created files DELETED), sequenced by each caller
# the way the updater and the installer sequence them.
# T14 spine_set/get_baseline — capture + read the
# base@install anchor (absence → rc 1, the `get` contract).
# Hermetic: baseline state dir pinned via ATRIUM_UPDATE_STATE_DIR so the live
# ~/.claude/data/update tree is NEVER touched; the lib is sourced under
# set -Eeuo pipefail proving its functions strict-mode-safe.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_LIB="${GA}/scripts/lib/apply-spine.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${REAL_LIB}" ]] || skip "apply-spine.sh not found: ${REAL_LIB}"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  # pwd -P resolves /var -> /private/var so all sandbox paths are canonical.
  WORK="$(cd -- "$(mktemp -d -t apply-spine-bats.XXXXXX)" && pwd -P)"
  NEW="${WORK}/new"     # staged new-release tree
  LIVE="${WORK}/live"   # live install root
  STATE="${WORK}/state" # pinned baseline state dir
  WORKDIR="${WORK}/wd"  # staging/ + snapshot/ work dir
  mkdir -p "${NEW}" "${LIVE}" "${STATE}" "${WORKDIR}"
  export ATRIUM_UPDATE_STATE_DIR="${STATE}"
}

teardown() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# helpers

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    sha256sum -- "$1" | awk '{print $1}'
  fi
}

# Echo a file's inode number, portable across GNU coreutils and BSD/macOS stat.
# `stat --version` succeeds only on GNU, so it is a reliable discriminator (a
# BSD `stat -f '%i'` means something entirely different on GNU — filesystem id —
# so a blind fallback would silently return the wrong number).
inode_of() {
  if stat --version >/dev/null 2>&1; then
    stat -c '%i' -- "$1" # GNU coreutils
  else
    stat -f '%i' -- "$1" # BSD / macOS
  fi
}

# Write file $2 (relative) with content $3 under root $1, creating parent dirs.
seed_file() {
  local root="$1" rel="$2" content="$3"
  mkdir -p -- "$(dirname -- "${root}/${rel}")"
  printf '%s' "${content}" >"${root}/${rel}"
}

# Create a symlink at $2 (relative) under root $1 holding the literal target
# text $3, creating parent dirs. The target itself is a separate row and exists
# only where a fixture seeds it, so a seeded link may be dangling by design.
seed_link() {
  local root="$1" rel="$2" target="$3"
  mkdir -p -- "$(dirname -- "${root}/${rel}")"
  ln -sfn -- "${target}" "${root}/${rel}"
}

# Build a manifest.json at $1 whose files[] + hashes map describe the files
# under root $2 listed in $3.. (relative paths). Hashes are the real shasum of
# the files under $2 (the new-release tree).
build_manifest() {
  local manifest="$1" root="$2"
  shift 2
  local rel files_json hashes_json entries="" first=1
  files_json="$(printf '%s\n' "$@" | jq -R . | jq -s .)"
  for rel in "$@"; do
    [[ "${first}" -eq 1 ]] || entries+=$'\n'
    first=0
    entries+="$(printf '%s\t%s' "${rel}" "$(sha256_of "${root}/${rel}")")"
  done
  hashes_json="$(printf '%s\n' "${entries}" \
    | jq -R 'split("\t") | {(.[0]): .[1]}' | jq -s 'add // {}')"
  jq -n --argjson f "${files_json}" --argjson h "${hashes_json}" \
    '{version: "1.0.0", files: $f, hashes: $h}' >"${manifest}"
}

# Source the lib under strict mode and run "$@" in the same shell.
spine() {
  set -Eeuo pipefail
  IFS=$'\n\t'
  # shellcheck source=/dev/null
  source "${REAL_LIB}"
  "$@"
}

# T13 — spine_find_changed_files

@test "T13: detects a content hash diff (changed file selected)" {
  seed_file "${NEW}" "hooks/a.sh" "new-content"
  seed_file "${LIVE}" "hooks/a.sh" "old-content"
  build_manifest "${WORK}/manifest.json" "${NEW}" "hooks/a.sh"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "hooks/a.sh" ]]
}

@test "T13: identical content is NOT selected" {
  seed_file "${NEW}" "hooks/a.sh" "same"
  seed_file "${LIVE}" "hooks/a.sh" "same"
  build_manifest "${WORK}/manifest.json" "${NEW}" "hooks/a.sh"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]]
  [[ -z "${output}" ]]
}

@test "T13: a file missing from the live install is selected (must install)" {
  seed_file "${NEW}" "scripts/new.sh" "brand-new"
  build_manifest "${WORK}/manifest.json" "${NEW}" "scripts/new.sh"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "scripts/new.sh" ]]
}

@test "T13: a MERGE-CLAIMED agent body is EXCLUDED, the rest of agents/ is SELECTED" {
  seed_file "${NEW}" "agents/dev-shell.md" "vendor-new-body"
  seed_file "${LIVE}" "agents/dev-shell.md" "local-learned-body"
  seed_file "${NEW}" "agents/GLASS_ATRIUM_GLOBAL_RULES.md" "vendor-charter"
  seed_file "${LIVE}" "agents/GLASS_ATRIUM_GLOBAL_RULES.md" "local-charter"
  seed_file "${NEW}" "agents/sub/nested.md" "vendor-nested"
  seed_file "${LIVE}" "agents/sub/nested.md" "local-nested"
  seed_file "${NEW}" "hooks/a.sh" "new"
  seed_file "${LIVE}" "hooks/a.sh" "old"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/dev-shell.md" "agents/GLASS_ATRIUM_GLOBAL_RULES.md" \
    "agents/sub/nested.md" "hooks/a.sh"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  # `|| return 1` is load-bearing: a mid-body bare `[[ ]]` is inert on bash 3.2.57
  # but GATES on CI's bash 5.3.9 (measured, bats 1.13.0 on both legs, so bash is
  # the variable, not bats).
  # the E4 merge CLAIMS a top-level agent body → the spine must never touch it
  [[ "${output}" != *"agents/dev-shell.md"* ]] || return 1
  # the merge reaches NEITHER the charter nor a nested doc (basename skip / the
  # non-recursive glob), so the spine owns them — the deploy partition, which
  # previously left both hash-verified by nobody.
  [[ "${output}" == *"agents/GLASS_ATRIUM_GLOBAL_RULES.md"* ]] || return 1
  [[ "${output}" == *"agents/sub/nested.md"* ]] || return 1
  [[ "${output}" == *"hooks/a.sh"* ]] || return 1
}

@test "T13: a changed overlay and a changed runtime config are SELECTED like any other row" {
  seed_file "${NEW}" "rules/x.local.md" "vendor-overlay"
  seed_file "${LIVE}" "rules/x.local.md" "local-overlay"
  seed_file "${NEW}" "config.toml" "vendor-config"
  seed_file "${LIVE}" "config.toml" "local-config"
  seed_file "${NEW}" "rules/real.md" "new"
  seed_file "${LIVE}" "rules/real.md" "old"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "rules/x.local.md" "config.toml" "rules/real.md"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  # the closing member: the selection is the merge's complement and nothing else,
  # so a row is withheld only by the merge claiming it
  [[ "${status}" -eq 0 ]] \
    && [[ "${output}" == *"rules/x.local.md"* ]] \
    && [[ "${output}" == *"config.toml"* ]] \
    && [[ "${output}" == *"rules/real.md"* ]]
}

@test "T13: loud-fail (rc 1) when a manifest path carries no hash" {
  seed_file "${LIVE}" "hooks/a.sh" "old"
  jq -n '{version:"1.0.0", files:["hooks/a.sh"], hashes:{}}' >"${WORK}/manifest.json"
  run spine spine_find_changed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"no hash for hooks/a.sh"* ]]
}

# T13 — spine_find_removed_files (retirement selection off the manifest `retired` map)
#
# BATS GATING NOTE: @test bodies run under errexit; a mid-body bare `[[ ]]` / `(( ))` is
# inert on bash 3.2.57 but GATES on CI's bash 5.3.9 — `[ ]` and plain commands gate on
# BOTH (measured, bats 1.13.0 on both legs, so bash is the variable, not bats). Every
# assertion below `return 1`s on mismatch, so each one fails the test on its own rather
# than being skipped past by the one after it.

# Build a manifest at $1 over root $2 whose `retired` map is the raw JSON object $3
# and whose files[] are $4.. (relative to $2). The map is passed as JSON rather than
# derived, because half these fixtures exist to drive a map the generator would never
# produce (a shipped-and-retired path, a malformed hash list).
build_manifest_retired() {
  local manifest="$1" root="$2" retired="$3"
  shift 3
  build_manifest "${manifest}" "${root}" "$@"
  jq --argjson r "${retired}" '. + {retired: $r}' -- "${manifest}" >"${manifest}.tmp"
  mv -f -- "${manifest}.tmp" "${manifest}"
}

# Echo a JSON object mapping $1 to a one-element list holding the live sha256 of
# ${LIVE}/$1 — the provenance-clean shape, stated once so a fixture cannot drift from
# the file it describes by hand-copying a hash.
retired_live_map() {
  jq -n --arg p "$1" --arg h "$(sha256_of "${LIVE}/$1")" '{($p): [$h]}'
}

# Echo a JSON object mapping $1 to a placeholder 64-hex hash of repeated char $2 — for
# keys whose live target is absent or not a regular file, so no real hash exists.
absent_hash_map() {
  local hash
  hash="$(printf '%064d' 0)"
  printf '{"%s":["%s"]}' "$1" "${hash//0/$2}"
}

@test "#13 retired: a pristine retired file is selected" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "scripts/test/gone.bats" "vendor-body"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "scripts/test/gone.bats")" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "scripts/test/gone.bats" ]] || return 1
}

@test "#13 retired: a path still in files[] is a tripwire row, never selected" {
  seed_file "${NEW}" "scripts/tool.sh" "shipped"
  seed_file "${LIVE}" "scripts/tool.sh" "shipped"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "scripts/tool.sh")" "scripts/tool.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"MALFORMED"* ]] || return 1
  [[ "${output}" == *"retired AND shipped"* ]] || return 1
  [[ -f "${LIVE}/scripts/tool.sh" ]] || return 1
}

@test "#13 retired: a live hash outside the recorded list is preserved with its row" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "scripts/lib/edited.sh" "vendor-body"
  local map
  map="$(retired_live_map "scripts/lib/edited.sh")"
  printf '%s' "user edited this" >"${LIVE}/scripts/lib/edited.sh"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" "${map}" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"user-modified, preserved"* ]] || return 1
  [[ "${output}" == *"scripts/lib/edited.sh"* ]] || return 1
  [[ "$(cat "${LIVE}/scripts/lib/edited.sh")" == "user edited this" ]] || return 1
}

@test "#13 retired: a merge-claimed path is excluded silently" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "agents/dev-gone.md" "vendor-body"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "agents/dev-gone.md")" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"agents/dev-gone.md"* ]] || return 1
}

@test "#13 retired: a migrations-family path is excluded with its named row" {
  local mig="monitor/prisma/migrations/20200101_init/migration.sql"
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "${mig}" "CREATE TABLE t();"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "${mig}")" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"family-excluded, never removed"* ]] || return 1
  [[ "${output}" == *"${mig}"* ]] || return 1
}

@test "#13 retired: a path already absent from the live install is a silent no-op" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(absent_hash_map "scripts/lib/never-here.sh" a)" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"never-here.sh"* ]] || return 1
}

@test "#13 retired: a symlink at a retired path is skipped with its named row" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_link "${LIVE}" "scripts/lib/linked.sh" "../../elsewhere.sh"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(absent_hash_map "scripts/lib/linked.sh" b)" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"not a regular file (symlink)"* ]] || return 1
  [[ -L "${LIVE}/scripts/lib/linked.sh" ]] || return 1
}

@test "#13 retired: a malformed hash list is a loud row and the pass continues" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "scripts/lib/bad.sh" "vendor-body"
  seed_file "${LIVE}" "scripts/lib/good.sh" "other-body"
  local good
  good="$(retired_live_map "scripts/lib/good.sh")"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(jq -n --argjson g "${good}" '$g + {"scripts/lib/bad.sh": []}')" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"scripts/lib/bad.sh carries no non-empty 64-hex hash list"* ]] || return 1
  [[ "${output}" == *"scripts/lib/good.sh"* ]] || return 1
}

@test "#13 retired: a manifest with no retired map emits one no-op row and selects nothing" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "scripts/lib/stale.sh" "vendor-body"
  build_manifest "${WORK}/manifest.json" "${NEW}" "hooks/keep.sh"
  run spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"carries no retired map"* ]] || return 1
  [[ -f "${LIVE}/scripts/lib/stale.sh" ]] || return 1
}

# Containment: a retired key naming a real, hash-matching file OUTSIDE the install root
# must be refused, so each physical-check escape fixture below seeds that file with its
# real hash — a fixture whose target is absent would pass without the refusal ever running.

# Echo the one stderr row a refused retired key $1 produces.
unsafe_row() {
  printf 'apply-spine: retired UNSAFE — %s escapes install root; skipped' "$1"
}

@test "#13 retired: an absolute key is refused with its UNSAFE row, never selected" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "x" "vendor-body"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "/x")" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ -z "${output}" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "/x")"* ]] || return 1
}

@test "#13 retired: a dot-dot key reaching a real file beside the install root is refused" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${STATE}" "request/pending.json" "operator-request"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "../state/request/pending.json")" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ -z "${output}" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "../state/request/pending.json")"* ]] || return 1
}

@test "#13 retired: a key through a symlinked directory to a file outside the root is refused" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${WORK}" "elsewhere/secret.json" "outside-body"
  ln -s -- "${WORK}/elsewhere" "${LIVE}/linked"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "linked/secret.json")" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ -z "${output}" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "linked/secret.json")"* ]] || return 1
}

@test "#13 retired: top-level and one-level keys stay selected under an aliased install root" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "top.txt" "top-body"
  seed_file "${LIVE}" "scripts/one.sh" "one-body"
  ln -s -- "${LIVE}" "${WORK}/live-alias"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(jq -n --argjson a "$(retired_live_map "top.txt")" \
      --argjson b "$(retired_live_map "scripts/one.sh")" '$a + $b')" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${WORK}/live-alias"
  [ "${status}" -eq 0 ] || return 1
  [ "${output}" = $'scripts/one.sh\ntop.txt' ] || return 1
  [[ "${stderr}" != *"UNSAFE"* ]] || return 1
}

@test "#13 retired: a refused key does not stop a contained key in the same map" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${STATE}" "pending.json" "operator-request"
  seed_file "${LIVE}" "scripts/lib/good.sh" "vendor-body"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(jq -n --argjson a "$(retired_live_map "../state/pending.json")" \
      --argjson b "$(retired_live_map "scripts/lib/good.sh")" '$a + $b')" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ "${output}" = "scripts/lib/good.sh" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "../state/pending.json")"* ]] || return 1
}

# The next two keys only the spelling check refuses: their target is inside the root or
# absent, so the physical check would select the first and silently skip the second.
@test "#13 retired: a dot-dot key resolving back inside the install root is refused" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "hooks/x.sh" "vendor-body"
  mkdir -p -- "${LIVE}/scripts"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "scripts/../hooks/x.sh")" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ -z "${output}" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "scripts/../hooks/x.sh")"* ]] || return 1
}

@test "#13 retired: a dot-dot key with no target still emits its UNSAFE row" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(absent_hash_map "../state/absent.json" c)" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ -z "${output}" ] || return 1
  [[ "${stderr}" == *"$(unsafe_row "../state/absent.json")"* ]] || return 1
}

@test "#13 retired: a dot-dot inside a segment name is not an escape and is selected" {
  seed_file "${NEW}" "hooks/keep.sh" "kept"
  seed_file "${LIVE}" "scripts/foo..bar" "vendor-body"
  build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
    "$(retired_live_map "scripts/foo..bar")" "hooks/keep.sh"
  run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
  [ "${status}" -eq 0 ] || return 1
  [ "${output}" = "scripts/foo..bar" ] || return 1
  [[ "${stderr}" != *"UNSAFE"* ]] || return 1
}

@test "retired sweep: a non-canonical spelling of a shipped path is refused, never selected" {
  seed_file "${NEW}" "scripts/tool.sh" "shipped"
  seed_file "${LIVE}" "scripts/tool.sh" "shipped"
  local key
  for key in "./scripts/tool.sh" "scripts//tool.sh" "scripts/./tool.sh"; do
    build_manifest_retired "${WORK}/manifest.json" "${NEW}" \
      "$(retired_live_map "${key}")" "scripts/tool.sh"
    run --separate-stderr spine spine_find_removed_files "${WORK}/manifest.json" "${LIVE}"
    [ "${status}" -eq 0 ] || {
      echo "${key}: status ${status}: ${stderr}"
      return 1
    }
    [ -z "${output}" ] || {
      echo "${key}: selected ${output}"
      return 1
    }
    [[ "${stderr}" == *"retired UNSAFE — ${key} is not a canonical path; skipped"* ]] || {
      echo "${key}: ${stderr}"
      return 1
    }
  done
}

@test "#13 retired: the un-moved record path is the baseline state dir's own" {
  run spine spine_retired_unmoved_path
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == "${STATE}/retired-unmoved.txt" ]] || return 1
}

@test "#13 key: the spelling predicate refuses exactly empty, absolute and dot-dot-segment keys, under both names" {
  local fn key
  local -a escaping=("" "/" "/scripts/x.sh" ".." "../x" "a/../b" "a/b/..")
  local -a contained=("a" "scripts/lib/x.sh" "foo..bar" "a/.../b" ".hidden/x")
  for fn in spine_is_escaping_key spine_is_escaping_retired_key; do
    for key in "${escaping[@]}"; do
      run spine "${fn}" "${key}"
      [ "${status}" -eq 0 ] || {
        printf '%s accepted escaping key "%s" (status %s)\n' "${fn}" "${key}" "${status}"
        return 1
      }
    done
    for key in "${contained[@]}"; do
      run spine "${fn}" "${key}"
      [ "${status}" -eq 1 ] || {
        printf '%s refused contained key "%s" (status %s)\n' "${fn}" "${key}" "${status}"
        return 1
      }
    done
  done
}

# T11 — spine_stage_and_verify

@test "T11 stage: staged copies verify against the manifest hashes" {
  seed_file "${NEW}" "hooks/a.sh" "alpha"
  seed_file "${NEW}" "scripts/b.sh" "beta"
  build_manifest "${WORK}/manifest.json" "${NEW}" "hooks/a.sh" "scripts/b.sh"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" "scripts/b.sh" \
      | spine_stage_and_verify "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  [[ "${status}" -eq 0 ]]
  [[ "$(sha256_of "${WORKDIR}/staging/hooks/a.sh")" == "$(sha256_of "${NEW}/hooks/a.sh")" ]]
}

@test "T11 stage: loud-fail on a hash mismatch, install untouched" {
  seed_file "${NEW}" "hooks/a.sh" "tampered-content"
  seed_file "${LIVE}" "hooks/a.sh" "live-unchanged"
  # manifest hash describes a DIFFERENT content than the new-release file
  seed_file "${WORK}" "decoy" "expected-content"
  local good_hash
  good_hash="$(sha256_of "${WORK}/decoy")"
  jq -n --arg h "${good_hash}" \
    '{version:"1.0.0", files:["hooks/a.sh"], hashes:{"hooks/a.sh":$h}}' \
    >"${WORK}/manifest.json"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" | spine_stage_and_verify "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"hash mismatch staging hooks/a.sh"* ]]
  # the live install was never read/written by staging
  [[ "$(cat "${LIVE}/hooks/a.sh")" == "live-unchanged" ]]
}

@test "T11 stage: loud-fail when a staged source file is missing" {
  build_manifest "${WORK}/manifest.json" "${NEW}"
  jq -n '{version:"1.0.0", files:["hooks/ghost.sh"], hashes:{"hooks/ghost.sh":"deadbeef"}}' \
    >"${WORK}/manifest.json"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/ghost.sh" | spine_stage_and_verify "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"staged source missing"* ]]
}

@test "T1 link: a link row whose target is NOT staged stages as a link and verifies" {
  # The manifest records the TARGET's content hash for a link row, and a link
  # preserved into staging is dangling there while its target stays out of the
  # change set — so the row can only verify at its release-tree position.
  seed_file "${NEW}" "agents/CHARTER.md" "charter-body"
  seed_link "${NEW}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "rules/glass-atrium/CHARTER.md" \
      | spine_stage_and_verify "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  # One && chain: a mid-body bare bracket is inert on bash 3.2.57 (on CI's bash
  # 5.3.9 it gates), so the chain keeps every member live on both legs. The
  # trailing member is the danglingness inside the staging dir, which is why the
  # hash is read at the source position.
  [[ "${status}" -eq 0 ]] \
    && [[ -L "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(readlink "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md")" == "../../agents/CHARTER.md" ]] \
    && [[ ! -e "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md" ]]
}

@test "T1 link: a staging copy that FAILS on a link row loud-fails the stage" {
  # A link row is hash-verified at its release-tree position, so the hash cannot
  # see a staged link that never landed — the copy's own status is the only
  # signal, and the substitution below is a copy that fails on every row.
  # The call carries the production caller's `|| rc=$?` form, which suspends
  # errexit for the whole invocation: with the status unchecked the run reports
  # a clean stage and the swap then finds nothing to move.
  seed_file "${NEW}" "agents/CHARTER.md" "charter-body"
  seed_link "${NEW}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    spine_copy_entry() { return 1; }
    rc=0
    printf "%s\n" "rules/glass-atrium/CHARTER.md" \
      | spine_stage_and_verify "$1" "$2" "$3" || rc=$?
    exit "${rc}"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  # One && chain: a mid-body bare bracket is inert on bash 3.2.57 (on CI's bash
  # 5.3.9 it gates), so the chain keeps every member live on both legs.
  [[ "${status}" -eq 1 ]] \
    && [[ "${output}" == *"staging copy failed"* ]] \
    && [[ ! -L "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md" ]]
}

@test "T1 link: with the link-preserving copy reverted the same fixture stages a REGULAR file" {
  # The load-bearing check for the staging branch: substituting the pre-T1
  # dereferencing copy on the identical fixture reproduces the loss, so the
  # branch is what preserves the link rather than the fixture being trivial.
  seed_file "${NEW}" "agents/CHARTER.md" "charter-body"
  seed_link "${NEW}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    spine_copy_entry() { cp -p -- "$1" "$2"; }
    printf "%s\n" "rules/glass-atrium/CHARTER.md" \
      | spine_stage_and_verify "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${WORKDIR}/staging"
  [[ "${status}" -eq 0 ]] \
    && [[ ! -L "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md" ]] \
    && [[ -f "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(cat "${WORKDIR}/staging/rules/glass-atrium/CHARTER.md")" == "charter-body" ]]
}

# T11 — spine_commit_staged (swap success + rollback on failure)

@test "T11 commit: swaps staged files into the live install" {
  seed_file "${WORKDIR}/staging" "hooks/a.sh" "NEW-a"
  seed_file "${WORKDIR}/staging" "scripts/b.sh" "NEW-b"
  seed_file "${LIVE}" "hooks/a.sh" "OLD-a"
  # scripts/b.sh is a brand-new file (no live original)
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" "scripts/b.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 0 ]]
  [[ "$(cat "${LIVE}/hooks/a.sh")" == "NEW-a" ]]
  [[ "$(cat "${LIVE}/scripts/b.sh")" == "NEW-b" ]]
}

@test "T11 commit: rolls back ALL on a mid-swap failure" {
  # Two files in sorted order: hooks/a.sh swaps first, then scripts/z.sh fails
  # (its staged source is intentionally absent), forcing rollback of hooks/a.sh.
  seed_file "${WORKDIR}/staging" "hooks/a.sh" "NEW-a"
  # scripts/z.sh staged source is MISSING → swap fails at the 2nd file
  seed_file "${LIVE}" "hooks/a.sh" "ORIGINAL-a"
  seed_file "${LIVE}" "scripts/z.sh" "ORIGINAL-z"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" "scripts/z.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"commit FAILED at scripts/z.sh"* ]]
  [[ "${output}" == *"rolling back"* ]]
  # hooks/a.sh restored to its pre-swap content
  [[ "$(cat "${LIVE}/hooks/a.sh")" == "ORIGINAL-a" ]]
  # scripts/z.sh (never reached) untouched
  [[ "$(cat "${LIVE}/scripts/z.sh")" == "ORIGINAL-z" ]]
}

@test "T11 commit: rollback removes a newly created file (no snapshot)" {
  # first file is brand-new (gets created), second fails → rollback must DELETE
  # the new file rather than restore a non-existent snapshot.
  seed_file "${WORKDIR}/staging" "scripts/created.sh" "FRESH"
  # scripts/z.sh staged source missing → fails after created.sh was made
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "scripts/created.sh" "scripts/z.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 1 ]]
  [[ ! -e "${LIVE}/scripts/created.sh" ]]
}

@test "rollback: a relative install root never deletes the created file and reports the refused removal" {
  seed_file "${WORK}/rel-live" "scripts/created.sh" "FRESH"
  run bash -c '
    set -Eeuo pipefail
    cd "$1"
    source "$2"
    spine_rollback "rel-live" "$1/no-snapshot" "scripts/created.sh"
  ' _ "${WORK}" "${REAL_LIB}"
  [[ "${status}" -eq 0 ]] \
    && [[ -f "${WORK}/rel-live/scripts/created.sh" ]] \
    && [[ "${output}" == *"rollback remove FAILED: scripts/created.sh"* ]]
}

@test "T1 link: a driven apply lands the live row as a link holding the release's target text" {
  seed_file "${NEW}" "agents/CHARTER.md" "charter-new"
  seed_link "${NEW}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  seed_file "${LIVE}" "agents/CHARTER.md" "charter-old"
  seed_link "${LIVE}" "rules/glass-atrium/CHARTER.md" "../../agents/OLD-CHARTER.md"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    mkdir -p -- "$4/staging" "$4/snapshot"
    printf "%s\n" "rules/glass-atrium/CHARTER.md" \
      | spine_stage_and_verify "$1" "$2" "$4/staging"
    printf "%s\n" "rules/glass-atrium/CHARTER.md" \
      | spine_commit_staged "$4/staging" "$3" "$4/snapshot"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${LIVE}" "${WORKDIR}"
  # the closing member: the row the link points at is a separate manifest row,
  # untouched by this change set
  [[ "${status}" -eq 0 ]] \
    && [[ -L "${LIVE}/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(readlink "${LIVE}/rules/glass-atrium/CHARTER.md")" == "$(readlink "${NEW}/rules/glass-atrium/CHARTER.md")" ]] \
    && [[ "$(cat "${LIVE}/agents/CHARTER.md")" == "charter-old" ]]
}

@test "T1 link: an apply carrying BOTH the link row and its target row lands both" {
  seed_file "${NEW}" "agents/CHARTER.md" "charter-new"
  seed_link "${NEW}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  seed_file "${LIVE}" "agents/CHARTER.md" "charter-old"
  seed_link "${LIVE}" "rules/glass-atrium/CHARTER.md" "../../agents/OLD-CHARTER.md"
  build_manifest "${WORK}/manifest.json" "${NEW}" \
    "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    mkdir -p -- "$4/staging" "$4/snapshot"
    printf "%s\n" "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md" \
      | spine_stage_and_verify "$1" "$2" "$4/staging"
    printf "%s\n" "agents/CHARTER.md" "rules/glass-atrium/CHARTER.md" \
      | spine_commit_staged "$4/staging" "$3" "$4/snapshot"
  ' _ "${REAL_LIB}" "${NEW}" "${WORK}/manifest.json" "${LIVE}" "${WORKDIR}"
  # the closing member: the two rows are one file again, so reading through the
  # link reaches the target's new content
  [[ "${status}" -eq 0 ]] \
    && [[ -L "${LIVE}/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(readlink "${LIVE}/rules/glass-atrium/CHARTER.md")" == "../../agents/CHARTER.md" ]] \
    && [[ "$(cat "${LIVE}/agents/CHARTER.md")" == "charter-new" ]] \
    && [[ "$(cat "${LIVE}/rules/glass-atrium/CHARTER.md")" == "charter-new" ]]
}

# #10 / #11 — atomic swap + atomic rollback restore (sibling temp + rename(2))

@test "#10/#11 commit: swap replaces the live file via atomic rename (inode changes, no temp residue)" {
  # The crux of #10: overwriting an EXISTING live file (e.g. the running
  # update.sh) in place keeps the SAME inode, so a process reading that inode
  # can see a half-written tail. An atomic temp+rename gives the path a NEW
  # inode; the old inode is unlinked-but-open and reaches clean EOF.
  seed_file "${WORKDIR}/staging" "scripts/update.sh" "NEW-self-updated-body"
  seed_file "${LIVE}" "scripts/update.sh" "OLD-running-body"
  local before after
  before="$(inode_of "${LIVE}/scripts/update.sh")"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "scripts/update.sh" | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 0 ]]
  [[ "$(cat "${LIVE}/scripts/update.sh")" == "NEW-self-updated-body" ]]
  after="$(inode_of "${LIVE}/scripts/update.sh")"
  # atomic rename => live path points at a fresh inode (in-place cp would keep it)
  [[ "${before}" != "${after}" ]]
  # no sibling temp leaked into the install dir
  run bash -c 'ls "$1"/scripts/*.tmp.* 2>/dev/null || true' _ "${LIVE}"
  [[ -z "${output}" ]]
}

@test "#11 rollback: in-isolation restore uses atomic rename (inode changes, content restored, no temp residue)" {
  # spine_rollback restoring a snapshot must NOT cp in place (a crash mid-copy
  # truncates the live target). Atomic temp+rename => the restored path gets a
  # fresh inode and the snapshot content lands intact.
  seed_file "${WORKDIR}/snapshot" "hooks/a.sh" "SNAP-pre-swap-body"
  seed_file "${LIVE}" "hooks/a.sh" "LIVE-corrupted-body"
  local before after
  before="$(inode_of "${LIVE}/hooks/a.sh")"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    spine_rollback "$1" "$2" "hooks/a.sh"
  ' _ "${REAL_LIB}" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 0 ]]
  [[ "$(cat "${LIVE}/hooks/a.sh")" == "SNAP-pre-swap-body" ]]
  after="$(inode_of "${LIVE}/hooks/a.sh")"
  [[ "${before}" != "${after}" ]]
  run bash -c 'ls "$1"/hooks/*.tmp.* 2>/dev/null || true' _ "${LIVE}"
  [[ -z "${output}" ]]
}

@test "#11 commit: rollback via atomic restore recovers pre-swap content after a mid-swap failure" {
  # Same shape as the existing rollback test, but asserts the atomic-restore
  # path end-to-end: hooks/a.sh swaps (atomic), scripts/z.sh's staged source is
  # missing → rollback atomically restores hooks/a.sh from its snapshot.
  seed_file "${WORKDIR}/staging" "hooks/a.sh" "NEW-a"
  seed_file "${LIVE}" "hooks/a.sh" "ORIGINAL-a"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" "scripts/z.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 1 ]]
  [[ "$(cat "${LIVE}/hooks/a.sh")" == "ORIGINAL-a" ]]
  # rollback left no sibling temp behind in the install dir
  run bash -c 'ls "$1"/hooks/*.tmp.* 2>/dev/null || true' _ "${LIVE}"
  [[ -z "${output}" ]]
}

@test "T1 link rollback: a failure AFTER the link row swapped restores it as a LINK with its original target" {
  # The failure path reaches the same destruction as the success path: without a
  # link-preserving snapshot the restore writes a regular file holding the OLD
  # target's bytes over the link position.
  seed_file "${LIVE}" "agents/CHARTER.md" "charter-live"
  seed_link "${LIVE}" "rules/glass-atrium/CHARTER.md" "../../agents/CHARTER.md"
  seed_link "${WORKDIR}/staging" "rules/glass-atrium/CHARTER.md" "../../agents/NEW-CHARTER.md"
  # scripts/z.sh has no staged source → the commit fails on the row AFTER the link
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "rules/glass-atrium/CHARTER.md" "scripts/z.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  # the failure-row member is load-bearing: it pins that the link row swapped
  # and the run then failed on a LATER row, which is what reaches the rollback
  [[ "${status}" -eq 1 ]] \
    && [[ "${output}" == *"commit FAILED at scripts/z.sh"* ]] \
    && [[ -L "${LIVE}/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(readlink "${LIVE}/rules/glass-atrium/CHARTER.md")" == "../../agents/CHARTER.md" ]]
}

@test "T1 link rollback: the same forced failure leaves the live link row PRESENT" {
  # Separate guard on the remove-if-no-snapshot default: the snapshot entry for a
  # link row is itself dangling inside the snapshot dir, and a dereferencing
  # snapshot test reads it as absent and DELETES the live row. This fixture's
  # live link points outside the install root, so -e is false for it and only
  # link-ness can witness that the row survived at all.
  seed_link "${LIVE}" "rules/glass-atrium/CHARTER.md" "../../agents/ABSENT-CHARTER.md"
  seed_link "${WORKDIR}/staging" "rules/glass-atrium/CHARTER.md" "../../agents/NEW-CHARTER.md"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "rules/glass-atrium/CHARTER.md" "scripts/z.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [[ "${status}" -eq 1 ]] \
    && [[ "${output}" == *"commit FAILED at scripts/z.sh"* ]] \
    && [[ ! -e "${LIVE}/rules/glass-atrium/CHARTER.md" ]] \
    && [[ -L "${LIVE}/rules/glass-atrium/CHARTER.md" ]] \
    && [[ "$(readlink "${LIVE}/rules/glass-atrium/CHARTER.md")" == "../../agents/ABSENT-CHARTER.md" ]]
}

# T14 — baseline capture + read

@test "T14: capture stores the manifest and read returns its path" {
  build_manifest "${WORK}/manifest.json" "${NEW}"
  jq -n '{version:"1.0.0", files:[], hashes:{}}' >"${WORK}/manifest.json"
  run spine spine_set_baseline "${WORK}/manifest.json"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${STATE}/baseline-manifest.json" ]]
  [[ -f "${STATE}/baseline-manifest.json" ]]
  # stored copy is byte-identical to the applied manifest
  [[ "$(sha256_of "${STATE}/baseline-manifest.json")" == "$(sha256_of "${WORK}/manifest.json")" ]]
  # read returns the path and rc 0
  run spine spine_get_baseline
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${STATE}/baseline-manifest.json" ]]
}

@test "T14: read returns rc 1 when no baseline has been captured (get contract)" {
  run spine spine_get_baseline
  [[ "${status}" -eq 1 ]]
  [[ -z "${output}" ]]
}

@test "T14: capture loud-fails when the source manifest is missing" {
  run spine spine_set_baseline "${WORK}/does-not-exist.json"
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"baseline source manifest missing"* ]]
}

@test "T14: an explicit state-dir argument overrides the env default" {
  local alt="${WORK}/alt-state"
  jq -n '{version:"1.0.0", files:[], hashes:{}}' >"${WORK}/manifest.json"
  run spine spine_set_baseline "${WORK}/manifest.json" "${alt}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${alt}/baseline-manifest.json" ]]
  run spine spine_get_baseline "${alt}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${alt}/baseline-manifest.json" ]]
}

# === T6 — jq-less manifest parse fallback (install.sh bootstrap surface) =====
# spine_stage_and_verify + spine_get_manifest_hash must work with jq HIDDEN
# (runnable-python3 fallback): install.sh sources this lib from the fresh bundle
# BEFORE ga-deps can ever install jq. jq is hidden via an allowlisted TOOLBIN of
# symlinks (the run's ONLY PATH entry) — never by touching the live system.

# Build the jq-less TOOLBIN. The python3 symlink resolves OFF /usr/bin, so the
# probe's Apple-shim CLT gate stays out of the way and the REAL python3 backs
# the hash lookups. bash is listed for #!/usr/bin/env bash shebang resolution.
t6_build_jqless_toolbin() {
  JQLESS_BIN="${WORK}/jqless-bin"
  mkdir -p "${JQLESS_BIN}"
  local t src
  for t in bash cat cp mkdir dirname shasum python3; do
    src="$(command -v "${t}")" || return 1
    ln -s "${src}" "${JQLESS_BIN}/${t}"
  done
}

@test "T6: jq-hidden end-to-end — spine_stage_and_verify verifies via the python3 fallback" {
  seed_file "${NEW}" "scripts/tool.sh" "tool content"
  seed_file "${NEW}" "hooks/h.sh" "hook content"
  build_manifest "${WORK}/manifest.json" "${NEW}" "scripts/tool.sh" "hooks/h.sh"
  t6_build_jqless_toolbin || return 1
  run env PATH="${JQLESS_BIN}" /bin/bash -c "
    set -Eeuo pipefail
    source '${REAL_LIB}'
    command -v jq >/dev/null 2>&1 && { echo 'jq NOT hidden'; exit 90; }
    printf '%s\n' 'scripts/tool.sh' 'hooks/h.sh' \
      | spine_stage_and_verify '${NEW}' '${WORK}/manifest.json' '${WORK}/staging'
  "
  [[ "${status}" -eq 0 ]]
  [[ -f "${WORK}/staging/scripts/tool.sh" ]]
  [[ -f "${WORK}/staging/hooks/h.sh" ]]
  [[ "$(sha256_of "${WORK}/staging/scripts/tool.sh")" == "$(sha256_of "${NEW}/scripts/tool.sh")" ]]
}

@test "T6: jq-hidden verify still LOUD-FAILS on a hash mismatch (fallback is no weaker)" {
  seed_file "${NEW}" "scripts/tool.sh" "original"
  build_manifest "${WORK}/manifest.json" "${NEW}" "scripts/tool.sh"
  printf 'tampered' >"${NEW}/scripts/tool.sh"
  t6_build_jqless_toolbin || return 1
  run env PATH="${JQLESS_BIN}" /bin/bash -c "
    set -Eeuo pipefail
    source '${REAL_LIB}'
    printf '%s\n' 'scripts/tool.sh' \
      | spine_stage_and_verify '${NEW}' '${WORK}/manifest.json' '${WORK}/staging'
  "
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"hash mismatch"* ]]
}

@test "T6: jq-hidden spine_get_manifest_hash parity — recorded hash echoed, unknown path empty" {
  seed_file "${NEW}" "scripts/tool.sh" "tool content"
  build_manifest "${WORK}/manifest.json" "${NEW}" "scripts/tool.sh"
  want="$(sha256_of "${NEW}/scripts/tool.sh")"
  t6_build_jqless_toolbin || return 1
  run env PATH="${JQLESS_BIN}" /bin/bash -c "
    set -Eeuo pipefail
    source '${REAL_LIB}'
    spine_get_manifest_hash '${WORK}/manifest.json' 'scripts/tool.sh'
  "
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${want}" ]]
  # unknown path → empty output, rc 0 (the `.hashes[$p] // empty` contract)
  run env PATH="${JQLESS_BIN}" /bin/bash -c "
    set -Eeuo pipefail
    source '${REAL_LIB}'
    spine_get_manifest_hash '${WORK}/manifest.json' 'no/such/path'
  "
  [[ "${status}" -eq 0 ]]
  [[ -z "${output}" ]]
}

@test "T6: neither jq nor python3 → spine_stage_and_verify loud-fails naming both parsers" {
  seed_file "${NEW}" "scripts/tool.sh" "tool content"
  build_manifest "${WORK}/manifest.json" "${NEW}" "scripts/tool.sh"
  BARE_BIN="${WORK}/bare-bin"
  mkdir -p "${BARE_BIN}"
  local t
  for t in bash cat cp mkdir dirname shasum; do
    ln -s "$(command -v "${t}")" "${BARE_BIN}/${t}"
  done
  run env PATH="${BARE_BIN}" /bin/bash -c "
    set -Eeuo pipefail
    source '${REAL_LIB}'
    printf '%s\n' 'scripts/tool.sh' \
      | spine_stage_and_verify '${NEW}' '${WORK}/manifest.json' '${WORK}/staging'
  "
  [[ "${status}" -eq 1 ]]
  [[ "${output}" == *"no JSON parser (jq or runnable python3)"* ]]
}

# === T4b — Tier-C negative guard ============================================
# The domain-data-separation seam moved the Tier-A daemon reports to
# ${GA_DATA_ROOT:-~/.glass-atrium}/data, but spine_baseline_dir (Tier C) must
# STILL default under ~/.claude — the updater consumes its own baseline during
# the very update that would relocate it, so it is deliberately left behind. This
# is a regression guard: it PASSES both before and after the seam conversion.

@test "T4b Tier-C guard: spine_baseline_dir with no override STILL resolves ~/.claude/data/update" {
  # setup() exports ATRIUM_UPDATE_STATE_DIR; strip it AND GA_DATA_ROOT so the bare
  # default surfaces — proving the seam did NOT drag Tier C to ~/.glass-atrium.
  run env -u ATRIUM_UPDATE_STATE_DIR -u GA_DATA_ROOT bash -c '
    set -Eeuo pipefail
    source "$1"
    spine_baseline_dir
  ' _ "${REAL_LIB}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "${HOME}/.claude/data/update" ]]
  [[ "${output}" != *".glass-atrium"* ]]
}

@test "T4b Tier-C guard: ATRIUM_UPDATE_STATE_DIR override still wins unchanged" {
  run env -u GA_DATA_ROOT ATRIUM_UPDATE_STATE_DIR="/tmp/custom-update-state" bash -c '
    set -Eeuo pipefail
    source "$1"
    spine_baseline_dir
  ' _ "${REAL_LIB}"
  [[ "${status}" -eq 0 ]]
  [[ "${output}" == "/tmp/custom-update-state" ]]
}

# === The roster path declaration ============================================
# The four roster paths are declared ONCE, as data beside the claim predicate, so the
# capture that iterates them, the dispatch that merges them and the predicate that
# claims them cannot drift into hand-agreed lists. These probes pin both halves —
# that the declared paths are real manifest rows the claim now holds, and that the
# claim is otherwise still decided by path shape, the four being the whole of the
# difference.

@test "the roster declaration holds exactly four merge-claimed manifest rows" {
  local manifest="${GA}/manifest.json" rel n=0
  [[ -f "${manifest}" ]] || skip "manifest.json not found: ${manifest}"
  # shellcheck source=/dev/null
  source "${REAL_LIB}"

  while IFS= read -r rel; do
    n=$((n + 1))
    # A mistyped key would capture nothing and fail SILENTLY at the sink.
    if ! jq -e --arg p "${rel}" '.files | index($p) != null' -- "${manifest}" >/dev/null; then
      echo "declared roster path is not a manifest row: ${rel}"
      return 1
    fi
    # The claim reads this declaration, so a declared path is claimed AND excluded
    # from the byte-swap — the dispatch is what delivers it from here on.
    if ! spine_is_merge_claimed_path "${rel}"; then
      echo "declared roster path is NOT merge-claimed: ${rel}"
      return 1
    fi
    if ! spine_is_excluded_path "${rel}"; then
      echo "declared roster path is NOT excluded from the byte-swap: ${rel}"
      return 1
    fi
  done < <(spine_get_roster_paths)
  [ "${n}" -eq 4 ]
}

# The predecessor of this probe asserted the two predicates classify EVERY row by
# path shape alone. The claim widening BREAKS that, and the break is declared here
# rather than absorbed: the oracle gains the declared roster rows as its second arm,
# and the rows on which the two arms disagree are asserted to be exactly those four,
# so a fifth path slipping into either predicate still fails.
@test "both predicates classify every manifest row by path shape or the declaration" {
  local manifest="${GA}/manifest.json" path oracle shape_oracle claimed excluded
  local mismatch="" widened="" n_widened=0
  [[ -f "${manifest}" ]] || skip "manifest.json not found: ${manifest}"
  # shellcheck source=/dev/null
  source "${REAL_LIB}"

  local declared
  declared=$'\n'"$(spine_get_roster_paths)"$'\n'

  while IFS= read -r path; do
    [[ -n "${path}" ]] || continue
    # The rule recomputed from the path shape alone, so this oracle cannot agree
    # with a drifted predicate.
    shape_oracle=0
    case "${path}" in
      agents/*/* | agents/GLASS_ATRIUM_GLOBAL_RULES.md) ;;
      agents/*.md) shape_oracle=1 ;;
      *) ;;
    esac
    oracle="${shape_oracle}"
    if [[ "${declared}" == *$'\n'"${path}"$'\n'* ]]; then
      oracle=1
    fi
    if [[ "${oracle}" -ne "${shape_oracle}" ]]; then
      widened="${widened}${path}"$'\n'
      n_widened=$((n_widened + 1))
    fi
    claimed=0
    if spine_is_merge_claimed_path "${path}"; then claimed=1; fi
    excluded=0
    if spine_is_excluded_path "${path}"; then excluded=1; fi
    if [[ "${claimed}" -ne "${oracle}" || "${excluded}" -ne "${oracle}" ]]; then
      mismatch="${mismatch}${path} (oracle=${oracle} claimed=${claimed} excluded=${excluded})"$'\n'
    fi
  done < <(jq -r '.files[]' -- "${manifest}")

  if [[ -n "${mismatch}" ]]; then
    echo "predicate classification disagrees with the path-shape rule:"
    printf '%s' "${mismatch}"
  fi
  [ -z "${mismatch}" ]
  # The whole of the widening, named: four rows the shape rule alone would not claim.
  if [[ "${n_widened}" -ne 4 ]]; then
    echo "rows claimed by the declaration rather than by shape (expected 4):"
    printf '%s' "${widened}"
  fi
  [ "${n_widened}" -eq 4 ]
}

# E5 — a directory symlink already inside the root: spelling passes, the write escapes

@test "E5 commit: a row through a symlinked directory rolls back and creates nothing outside" {
  mkdir -p "${WORK}/outside"
  ln -s "${WORK}/outside" "${LIVE}/ext"
  seed_file "${WORKDIR}/staging" "hooks/a.sh" "NEW-a"
  seed_file "${WORKDIR}/staging" "ext/new/x.sh" "ESCAPED"
  seed_file "${LIVE}" "hooks/a.sh" "ORIGINAL-a"
  run bash -c '
    set -Eeuo pipefail
    source "$1"; shift
    printf "%s\n" "hooks/a.sh" "ext/new/x.sh" \
      | spine_commit_staged "$1" "$2" "$3"
  ' _ "${REAL_LIB}" "${WORKDIR}/staging" "${LIVE}" "${WORKDIR}/snapshot"
  [ "${status}" -eq 1 ] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *"write target escapes install root — ext/new/x.sh"* ]] || return 1
  [[ "${output}" == *"commit FAILED at ext/new/x.sh"* ]] || return 1
  # checked before mkdir -p: not even the empty directory lands outside
  [ ! -e "${WORK}/outside/new" ] || return 1
  [ "$(cat "${LIVE}/hooks/a.sh")" = "ORIGINAL-a" ] || return 1
}

# write-target walk — every input terminates; a relative walk with no existing ancestor fails closed

# write_target_verdict CWD INPUT ROOT — echoes rc 0 (escaping) / 1 (contained), or `hang` when
# the predicate has not returned within ~5s. Backgrounded so a spinning walk reads RED, never hangs the suite.
write_target_verdict() {
  local verdict="${WORK}/verdict" pid tick
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${verdict}"; then rm -f -- "${verdict:?}"; fi
  bash -c '
    set -Eeuo pipefail
    source "$1"
    cd -- "$2"
    rc=0
    spine_is_escaping_write_target "$3" "$4" || rc=$?
    printf "%s" "${rc}" >"$5.tmp" && mv -- "$5.tmp" "$5"
  ' _ "${REAL_LIB}" "$1" "$2" "$3" "${verdict}" &
  pid=$!
  for ((tick = 0; tick < 50; tick++)); do
    [[ -s "${verdict}" ]] && break
    sleep 0.1
  done
  if [[ ! -s "${verdict}" ]]; then
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
    printf 'hang\n'
    return 0
  fi
  wait "${pid}" || true
  cat -- "${verdict}"
}

@test "write target: a relative path with no existing ancestor terminates and fails closed" {
  local input got
  for input in "missing/a/b" "missing/a" "missing" "missing/"; do
    got="$(write_target_verdict "${WORK}" "${input}" "${LIVE}")"
    [ "${got}" = "0" ] || {
      printf 'input=%s verdict=%s (expected 0 = escaping)\n' "${input}" "${got}"
      return 1
    }
  done
}

@test "write target: a relative path under an existing in-root directory stays contained" {
  mkdir -p "${LIVE}/hooks"
  local got
  got="$(write_target_verdict "${LIVE}" "hooks/new/x.sh" "${LIVE}")"
  [ "${got}" = "1" ] || {
    printf 'verdict=%s (expected 1 = contained)\n' "${got}"
    return 1
  }
}
