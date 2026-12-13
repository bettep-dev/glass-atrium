#!/usr/bin/env bats
# install.sh suite (P2-T1/P2-T4 acceptance) — pins the no-.git bundle-install
# contract of the root install.sh, driven hermetically through its test seam
# (GA_INSTALL_SRC_BUNDLE + GA_INSTALL_SRC_MANIFEST: install from a local bundle +
# manifest verbatim, no gh/network). The 7 cases:
# 1. fresh install → runnable no-.git tree (launcher + monitor/ + config + persisted
#    install manifest, NO .git).
# 2. reinstall is merge-not-wipe → the preserve-set (agents-bak/wiki/secrets/rendered/
#    data/config.toml/.update-state) stays BYTE-INTACT across a version-bump extract.
# 3. idempotency → same version + passing verify is the documented no-op, zero churn.
# 4. same-version-different-bytes → per-file SHA-256 verify rejects with exit 15
#    (EXIT_VERIFY_FAILED), writing NOTHING into GA_DIR.
# 5. release scope → SCOPE_PATHS (the structural exclusion layer, NOT .gitignore)
#    keeps agents-bak/wiki/secrets/rendered/data out of files[]+bundle even when
#    those state dirs are adversarially git-tracked.
# 6. consent gate → a prior extract (manifest present, ZERO GA-pointing links) never
#    fires the mirror farm on a re-run.
# 7. consent gate → GA-pointing facade links arm the reinstall-parity refresh
#    (incident #58325 coverage).
# Hermetic: a per-test mktemp sandbox holds a SYNTHETIC source tree (launcher + lib/
# + monitor/ + a REAL copy of scripts/lib/apply-spine.sh, load-bearing because
# verify_bundle sources the spine FROM THE EXTRACTED bundle) + a release built like
# publish-release.sh::build_assets. install.sh runs against a sandbox GA_DIR under a
# sandbox HOME with GA_NO_RUN=1, so the live ~/.glass-atrium, real HOME, launchd, and
# the launcher exec are NEVER touched.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
INSTALL_SH="${GA}/install.sh"
REAL_SPINE="${GA}/scripts/lib/apply-spine.sh"
REAL_FARM="${GA}/scripts/lib/mirror-farm.sh"
REAL_GENMAN="${GA}/scripts/generate-manifest.sh"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

# Octal permission of a file — BSD stat first, GNU fallback. Output-validated: GNU
# `stat -f` is filesystem status, so the exit code alone cannot select the form.
mode_of() {
  local m
  m="$(stat -f '%Lp' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || m="$(stat -c '%a' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || return 1
  printf '%s\n' "${m}"
}

setup() {
  [[ -f "${INSTALL_SH}" ]] || skip "install.sh not found: ${INSTALL_SH}"
  [[ -f "${REAL_SPINE}" ]] || skip "apply-spine.sh not found: ${REAL_SPINE}"
  [[ -f "${REAL_FARM}" ]] || skip "mirror-farm.sh not found: ${REAL_FARM}"
  # pwd -P resolves /var -> /private/var so paths the test computes match the
  # paths install.sh derives (same idiom as generate-manifest.bats).
  WORK="$(cd -- "$(mktemp -d -t ga-install-bats.XXXXXX)" && pwd -P)"
  FAKE_HOME="${WORK}/home" # belt-and-suspenders: nothing may deref the real HOME
  TARGET="${WORK}/target"  # the GA_DIR under test — never the real ~/.glass-atrium
  SRC="${WORK}/src"        # synthetic minimal release source tree
  RELEASE="${WORK}/release"
  mkdir -p "${FAKE_HOME}" "${RELEASE}"
  build_src_tree
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# install.sh's preflight accepts macOS and Linux (named exit 10 elsewhere) — cases 1-4
# drive the real script, so they skip only on a platform the installer refuses.
require_supported_os() {
  case "$(uname -s)" in
    Darwin | Linux) ;;
    *) skip "install.sh preflight requires macOS or Linux" ;;
  esac
}

# The synthetic release member set (== manifest.files of every built release).
# scripts/lib/apply-spine.sh and scripts/lib/mirror-farm.sh are load-bearing:
# verify_bundle sources the spine and refresh_mirror_farm sources the farm lib
# from the EXTRACTED bundle, so both must be hashed members like everything else.
list_members() {
  cat <<'MEMBERS'
agents/alpha.md
config.toml.example
glass-atrium
lib/ga-core.sh
monitor/package.json
requirements.txt
scripts/lib/apply-spine.sh
scripts/lib/mirror-farm.sh
scripts/lib/path-guard.sh
MEMBERS
}

# Minimal source tree that makes the installed result "runnable" by install.sh's
# own definition: an executable launcher (the handoff -x gate) plus the
# INCLUDE-B runtime members the plan requires present after a fresh install.
build_src_tree() {
  mkdir -p "${SRC}/agents" "${SRC}/lib" "${SRC}/monitor" "${SRC}/scripts/lib"
  printf '# agent alpha v1\n' >"${SRC}/agents/alpha.md"
  printf '# config template v1\n' >"${SRC}/config.toml.example"
  # Recording stub launcher: the consent-gate cases (6-7) assert whether the
  # installer's mirror refresh actually shelled out to `glass-atrium agents-only`
  # (the farm subprocess inherits GA_FARM_CALL_LOG from run_install's env).
  cat >"${SRC}/glass-atrium" <<'LAUNCHER'
#!/usr/bin/env bash
if [[ "${1:-}" == "agents-only" && -n "${GA_FARM_CALL_LOG:-}" ]]; then
  printf 'agents-only\n' >>"${GA_FARM_CALL_LOG}"
fi
exit 0
LAUNCHER
  chmod +x "${SRC}/glass-atrium"
  printf '# ga-core stub v1\n' >"${SRC}/lib/ga-core.sh"
  printf '{"name":"monitor-stub"}\n' >"${SRC}/monitor/package.json"
  printf 'stub-dep==0.0.0\n' >"${SRC}/requirements.txt"
  cp -p "${REAL_SPINE}" "${SRC}/scripts/lib/apply-spine.sh"
  cp -p "${REAL_SPINE%/*}/path-guard.sh" "${SRC}/scripts/lib/path-guard.sh"
  cp -p "${REAL_FARM}" "${SRC}/scripts/lib/mirror-farm.sh"
}

# Echo the lowercase 64-hex SHA-256 of a file — shasum (macOS) preferred,
# sha256sum (GNU) fallback, same precedence as generate-manifest.sh.
sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" | awk '{print $1}'
  else
    sha256sum -- "$1" | awk '{print $1}'
  fi
}

# Build a release the way publish-release.sh::build_assets does: a manifest
# {version, files, hashes} over EXACTLY the member list, then
# `tar -czf … -C <src> -T <filelist>`. Overwrites ${RELEASE}/manifest.json +
# ${RELEASE}/bundle.tar.gz. Args: $1 = version to stamp.
build_release() {
  local version="$1" f files_json hashes_json
  files_json="$(list_members | jq -R . | jq -s .)"
  hashes_json="$(
    while IFS= read -r f; do
      printf '%s\t%s\n' "${f}" "$(sha256_of "${SRC}/${f}")"
    done < <(list_members) | jq -R 'split("\t") | {(.[0]): .[1]}' | jq -s 'add // {}'
  )"
  jq -n --arg ver "${version}" \
    --argjson files "${files_json}" --argjson hashes "${hashes_json}" \
    '{version: $ver, files: $files, hashes: $hashes}' >"${RELEASE}/manifest.json"
  list_members >"${RELEASE}/filelist.txt"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"
}

# Run install.sh through the local-bundle seam against the sandbox GA_DIR.
# GA_NO_RUN keeps handoff() from exec'ing the launcher; `run` sets the usual
# $status/$output globals for the calling test.
run_install() {
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GA_DIR="${TARGET}" \
    GA_NO_RUN=1 \
    GA_FARM_CALL_LOG="${WORK}/farm-calls.log" \
    GA_INSTALL_SRC_BUNDLE="${RELEASE}/bundle.tar.gz" \
    GA_INSTALL_SRC_MANIFEST="${RELEASE}/manifest.json" \
    bash "${INSTALL_SH}"
}

# 1. fresh install → runnable no-.git tree

@test "fresh install from a local bundle+manifest (test seam) yields a runnable no-.git tree" {
  require_supported_os
  build_release "1.0.0-test"
  run_install
  [ "$status" -eq 0 ]
  [[ "$output" == *"test seam"* ]]     # the network path was never taken
  [[ "$output" == *"fresh extract"* ]] # fresh-install branch, not update-in-place
  [[ "$output" == *"GA_NO_RUN set"* ]] # install-only: launcher hint, no exec
  [[ -f "${TARGET}/lib/ga-core.sh" ]]
  [[ -f "${TARGET}/monitor/package.json" ]]
  [[ -f "${TARGET}/config.toml.example" ]]
  [[ -f "${TARGET}/requirements.txt" ]]
  [[ -f "${TARGET}/agents/alpha.md" ]]
  [[ -x "${TARGET}/glass-atrium" ]] # mode preserved through staging + cp -Rp
  # the release manifest is persisted as the install manifest (idempotency key)
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.0.0-test" ]]
  [[ ! -e "${TARGET}/.git" ]] # no-.git topology — a bundle extract, not a clone
}

# 2. reinstall preserves runtime data byte-intact (merge-not-wipe)

@test "reinstall over an existing tree keeps the preserve-set byte-intact (merge-not-wipe)" {
  require_supported_os
  build_release "1.0.0-test"
  run_install
  [ "$status" -eq 0 ]

  # seed runtime data — NONE of these is a bundle member, so the additive
  # extract-in-place below must leave every byte alone
  local -a preserved=(
    "agents-bak/2026-01-01_p1/alpha.md.bak"
    "wiki/notes/note.md"
    "secrets/placeholder.txt"
    "rendered/report.html"
    "data/state.json"
    "config.toml"
    ".update-state"
  )
  local rel
  for rel in "${preserved[@]}"; do
    mkdir -p "${TARGET}/$(dirname -- "${rel}")" "${WORK}/expected/$(dirname -- "${rel}")"
    printf 'SENTINEL %s pre-reinstall bytes\n' "${rel}" >"${TARGET}/${rel}"
    cp -p "${TARGET}/${rel}" "${WORK}/expected/${rel}"
  done

  # a version-bump release with a changed member → a REAL extract-in-place runs
  # (a same-version reinstall would no-op and prove nothing about preservation)
  printf '# agent alpha v2\n' >"${SRC}/agents/alpha.md"
  build_release "1.0.1-test"
  run_install
  [ "$status" -eq 0 ]
  [[ "$output" == *"Updating in place"* ]]

  # the extract genuinely ran: member updated + install manifest bumped …
  [[ "$(cat "${TARGET}/agents/alpha.md")" == "# agent alpha v2" ]]
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.0.1-test" ]]
  # … and every preserve-set file survived BYTE-INTACT
  for rel in "${preserved[@]}"; do
    cmp -s -- "${TARGET}/${rel}" "${WORK}/expected/${rel}" || {
      echo "preserve-set file mutated by reinstall: ${rel}" >&2
      return 1
    }
  done
}

# 3. idempotency: same version + passing verify = no-op

@test "idempotent reinstall: same version + passing verify is a documented no-op (zero churn)" {
  require_supported_os
  build_release "1.0.0-test"
  run_install
  [ "$status" -eq 0 ]

  # churn canary: a local mutation of a BUNDLE MEMBER — a re-extract would
  # clobber it back to the bundle bytes; the same-version no-op must not
  printf '# locally mutated after install\n' >>"${TARGET}/agents/alpha.md"

  run_install
  [ "$status" -eq 0 ]
  [[ "$output" == *"already installed"* ]] # the documented no-op signal
  [[ "$output" == *"no extract needed"* ]]
  grep -q 'locally mutated after install' "${TARGET}/agents/alpha.md" # untouched → genuine no-op
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.0.0-test" ]]
}

# 4. same-version-different-bytes → per-file verify rejects (exit 15)

@test "same-version-different-bytes: per-file SHA-256 verify rejects loudly (exit 15), zero writes" {
  require_supported_os
  build_release "1.0.0-test"
  run_install
  [ "$status" -eq 0 ]

  # tamper: rebuild ONLY the bundle from mutated bytes, keeping the v1 manifest
  # (same version, same recorded hashes) → the staging hash gate must trip
  # BEFORE the same-version idempotency check can silently no-op it
  printf '# agent alpha TAMPERED\n' >"${SRC}/agents/alpha.md"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"

  run_install
  [ "$status" -eq 15 ]                       # EXIT_VERIFY_FAILED, the named code
  [[ "$output" == *"hash mismatch"* ]]       # apply-spine names the failing check
  [[ "$output" == *"refusing to install"* ]] # install.sh loud-fail wrapper
  # the reject happened in scratch staging — the live target saw ZERO writes
  [[ "$(cat "${TARGET}/agents/alpha.md")" == "# agent alpha v1" ]]
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.0.0-test" ]]
}

@test "partial bundle: a spine that cannot load its path guard fails verify (exit 15), zero writes" {
  require_supported_os
  local members
  members="$(list_members | grep -vxF 'scripts/lib/path-guard.sh')"
  list_members() { printf '%s\n' "${members}"; }
  build_release "1.0.0-test"

  run_install
  [[ "${status}" -eq 15 ]] || return 1
  [[ "${output}" == *'cannot source the shared path guard'* ]] || return 1
  [[ "${output}" == *'failed to load'* ]] || return 1
  [[ ! -e "${TARGET}" ]] || return 1
}

# 5. release scope: state dirs never enter files[] or the bundle

@test "release scope: agents-bak/wiki/secrets/rendered/data never enter manifest.files or the bundle" {
  command -v git >/dev/null 2>&1 || skip "git required"
  [[ -f "${REAL_GENMAN}" ]] || skip "generate-manifest.sh not found: ${REAL_GENMAN}"

  # sandbox repo, generate-manifest.bats hermetic idiom: a COPY of the real
  # generator so its BASH_SOURCE-derived GA_ROOT resolves to the sandbox
  local repo="${WORK}/repo"
  mkdir -p "${repo}/scripts/lib" "${repo}/agents" "${repo}/rules" \
    "${repo}/agents-bak/2026-01-01_p1" "${repo}/wiki" "${repo}/secrets" \
    "${repo}/rendered" "${repo}/data"
  cp "${REAL_GENMAN}" "${repo}/scripts/generate-manifest.sh"
  # the generator sources the spine (retired-map family bar) and the tracked-path
  # oracle and refuses (exit 7) without either, so the sandbox repo carries both.
  cp "${GA}/scripts/lib/apply-spine.sh" "${repo}/scripts/lib/apply-spine.sh"
  cp "${GA}/scripts/lib/path-guard.sh" "${repo}/scripts/lib/path-guard.sh"
  cp "${GA}/scripts/lib/tracked-paths.sh" "${repo}/scripts/lib/tracked-paths.sh"
  printf '{"files":[],"hashes":{}}\n' \
    >"${repo}/manifest.json"
  printf '# agent alpha\n' >"${repo}/agents/alpha.md"
  printf '# rule beta\n' >"${repo}/rules/beta.md"
  # state files, ADVERSARIALLY git-tracked below: SCOPE_PATHS (not .gitignore)
  # is the structural exclusion layer the release relies on — prove it holds
  # even when a state file has been committed
  printf 'bak sentinel\n' >"${repo}/agents-bak/2026-01-01_p1/alpha.md.bak"
  printf 'wiki sentinel\n' >"${repo}/wiki/note.md"
  printf 'secret-placeholder sentinel\n' >"${repo}/secrets/placeholder.txt"
  printf 'rendered sentinel\n' >"${repo}/rendered/report.html"
  printf 'data sentinel\n' >"${repo}/data/state.json"
  git -C "${repo}" init -q
  git -C "${repo}" config user.email bats@test.local
  git -C "${repo}" config user.name bats
  git -C "${repo}" add -A
  git -C "${repo}" commit -qm init

  run "${repo}/scripts/generate-manifest.sh"
  [ "$status" -eq 0 ]

  # manifest.files (the release member-list SoT): zero state-dir entries …
  local files
  files="$(jq -r '.files[]' "${repo}/manifest.json")"
  [[ -n "${files}" ]]
  run grep -E '^(agents-bak|wiki|secrets|rendered|data)/' <<<"${files}"
  [ "$status" -ne 0 ]
  [[ -z "$output" ]]
  # … while in-scope members ARE listed (the exclusion is not an empty set)
  grep -qx 'agents/alpha.md' <<<"${files}"

  # build the bundle the way publish-release.sh::build_assets does and assert
  # the ACTUAL tar member list carries no state-dir member either
  local filelist="${WORK}/repo-filelist.txt" bundle="${WORK}/repo-bundle.tar.gz" members
  jq -r '.files[]' "${repo}/manifest.json" >"${filelist}"
  tar -czf "${bundle}" -C "${repo}" -T "${filelist}"
  members="$(tar -tzf "${bundle}")"
  run grep -E '^(agents-bak|wiki|secrets|rendered|data)/' <<<"${members}"
  [ "$status" -ne 0 ]
  [[ -z "$output" ]]
  grep -qx 'agents/alpha.md' <<<"${members}"
}

# 6. consent gate: manifest-present + zero-links → NO farm write

@test "consent gate: a prior extract without a consented deploy never fires the mirror farm" {
  require_supported_os
  build_release "1.0.0-test"
  run_install # fresh extract — the user then exits the menu WITHOUT installing
  [ "$status" -eq 0 ]

  # the reachable corner: GA_DIR/manifest.json persisted (extract evidence
  # only), a real facade home exists, but it holds ZERO GA-pointing links —
  # no consented deploy ever ran
  mkdir -p "${FAKE_HOME}/.claude"
  run_install # re-run the installer over the existing extract
  [ "$status" -eq 0 ]
  [[ "$output" == *"consent gate"* ]]        # the gate skip is the taken path
  [[ ! -e "${WORK}/farm-calls.log" ]]        # `agents-only` was never invoked
  [[ -z "$(ls -A "${FAKE_HOME}/.claude")" ]] # the facade saw zero writes
}

# 7. consent gate: GA-pointing links present → reinstall refresh fires

@test "consent gate: an existing consented deploy (GA-pointing links) arms the reinstall refresh" {
  require_supported_os
  build_release "1.0.0-test"
  run_install
  [ "$status" -eq 0 ]

  # evidence of a prior consented deploy: a facade symlink pointing into
  # GA_DIR — the artifact only the menu Install / agents-only path creates
  mkdir -p "${FAKE_HOME}/.claude/agents"
  ln -s "${TARGET}/agents/alpha.md" "${FAKE_HOME}/.claude/agents/alpha.md"

  # a version-bump reinstall (the incident #58325 scenario: new files land)
  printf '# agent alpha v2\n' >"${SRC}/agents/alpha.md"
  build_release "1.0.1-test"
  run_install
  [ "$status" -eq 0 ]
  [[ "$output" == *"refreshing facade mirrors"* ]] # the farm path was taken
  grep -qx 'agents-only' "${WORK}/farm-calls.log"  # the canonical entrypoint ran
}

# 8. manifest key containment: refused before verify_bundle, nothing written

# Release whose files[] row `lnk/../../escaped.txt` resolves to a REAL hashed member:
# the bundle ships `lnk` as a link two levels deep, so the row reads `escaped.txt`
# in the release tree while `mkdir -p` makes `lnk` a plain directory in staging and
# GA_DIR — there the same row lands one level ABOVE the root. `lnk` itself is a
# tarball member only, never a files[] row, so staging never copies the link.
build_escaping_release() {
  mkdir -p "${SRC}/a/b"
  printf 'escaped payload\n' >"${SRC}/escaped.txt"
  ln -s a/b "${SRC}/lnk"
  build_release "1.0.0-test"
  jq --arg h "$(sha256_of "${SRC}/escaped.txt")" \
    '.files += ["lnk/../../escaped.txt"] | .hashes["lnk/../../escaped.txt"] = $h' \
    "${RELEASE}/manifest.json" >"${RELEASE}/manifest.tmp"
  mv -f -- "${RELEASE}/manifest.tmp" "${RELEASE}/manifest.json"
  printf 'escaped.txt\nlnk\na\n' >>"${RELEASE}/filelist.txt"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"
}

@test "install: an escaping files[] row exits 20 before verify_bundle and writes nothing" {
  require_supported_os
  build_escaping_release
  run_install
  [ "${status}" -eq 20 ] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *'manifest key escapes the install root: lnk/../../escaped.txt'* ]] || return 1
  [[ "${output}" != *'Verifying per-file SHA-256'* ]] || return 1
  [ ! -e "${WORK}/escaped.txt" ] || return 1
  [ ! -e "${TARGET}" ] || return 1
}

@test "install: an escaping modes key exits 20 and leaves the outside file's mode alone" {
  require_supported_os
  build_release "1.0.0-test"
  printf 'outside\n' >"${WORK}/outside.txt"
  chmod 600 "${WORK}/outside.txt"
  jq '.modes = {"glass-atrium": "755", "../outside.txt": "755"}' \
    "${RELEASE}/manifest.json" >"${RELEASE}/manifest.tmp"
  mv -f -- "${RELEASE}/manifest.tmp" "${RELEASE}/manifest.json"
  run_install
  [ "${status}" -eq 20 ] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *'manifest key escapes the install root: ../outside.txt'* ]] || return 1
  [ "$(mode_of "${WORK}/outside.txt")" = "600" ] || return 1
  [ ! -e "${TARGET}" ] || return 1
}

# 9. write-site physical checks: a directory symlink already inside GA_DIR (E5)

# Seed a prior install (older version) whose GA_DIR holds `ext` -> a directory outside
# it, with a 600 file there — the in-place update path, past the foreign-content guard.
seed_symlinked_target_dir() {
  mkdir -p "${TARGET}" "${WORK}/outside"
  printf '{"version":"0.9.0-old","files":[],"hashes":{}}\n' >"${TARGET}/manifest.json"
  printf 'outside\n' >"${WORK}/outside/f.txt"
  chmod 600 "${WORK}/outside/f.txt"
  ln -s "${WORK}/outside" "${TARGET}/ext"
}

@test "install: a files[] row through a symlinked GA_DIR directory exits 17 and creates nothing outside" {
  require_supported_os
  seed_symlinked_target_dir
  mkdir -p "${SRC}/ext/new"
  printf 'payload\n' >"${SRC}/ext/new/x.txt"
  build_release "1.0.0-test"
  jq --arg h "$(sha256_of "${SRC}/ext/new/x.txt")" \
    '.files += ["ext/new/x.txt"] | .hashes["ext/new/x.txt"] = $h' \
    "${RELEASE}/manifest.json" >"${RELEASE}/manifest.tmp"
  mv -f -- "${RELEASE}/manifest.tmp" "${RELEASE}/manifest.json"
  printf 'ext/new/x.txt\n' >>"${RELEASE}/filelist.txt"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"
  run_install
  [ "${status}" -eq 17 ] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *'write target escapes the install root: ext/new/x.txt'* ]] || return 1
  [ ! -e "${WORK}/outside/new" ] || return 1
}

@test "install: a modes key through a symlinked GA_DIR directory is skipped with a WARN" {
  require_supported_os
  seed_symlinked_target_dir
  build_release "1.0.0-test"
  jq '.modes = {"glass-atrium": "755", "ext/f.txt": "755"}' \
    "${RELEASE}/manifest.json" >"${RELEASE}/manifest.tmp"
  mv -f -- "${RELEASE}/manifest.tmp" "${RELEASE}/manifest.json"
  run_install
  [ "${status}" -eq 0 ] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *'WARN: mode target escapes the install root (skipped): ext/f.txt'* ]] || return 1
  [ "$(mode_of "${WORK}/outside/f.txt")" = "600" ] || return 1
  [ -x "${TARGET}/glass-atrium" ] || return 1
}

@test "install: the bootstrap path guard answers every input class exactly as the shared guard" {
  local boot="${BATS_TEST_TMPDIR}/bootstrap-guard.sh" input shared booted
  awk '/^ga_guard_path\(\) \{/ { f = 1 } f { print } f && /^}/ { exit }' "${INSTALL_SH}" >"${boot}"
  [[ -s "${boot}" ]] || { echo "install.sh defines no ga_guard_path"; return 1; }
  for input in "" "/" "//" "rel/dir" "./dir" "../dir" "/abs/dir" "/abs/dir/"; do
    shared="$(bash -c 'source "$1"; ga_guard_path "$2" 2>&1; printf "rc=%s" "$?"' _ "${GA}/scripts/lib/path-guard.sh" "${input}")"
    booted="$(bash -c 'source "$1"; ga_guard_path "$2" 2>&1; printf "rc=%s" "$?"' _ "${boot}" "${input}")"
    [[ "${booted}" == "${shared}" ]] || { echo "diverges on '${input}': install=${booted} shared=${shared}"; return 1; }
  done
}

# Downgrade guard, pre-source hash checks and argument parsing. These cases stop at
# or before verify_bundle, so a `uname` stub that answers Darwin lets them run on any
# runner; the full install they set up first goes through the same stub.
fake_darwin() {
  mkdir -p "${WORK}/fakebin"
  cat >"${WORK}/fakebin/uname" <<'UNAME'
#!/bin/sh
if [ "${1:-}" = "-s" ]; then echo Darwin; exit 0; fi
exec /usr/bin/uname "$@"
UNAME
  chmod +x "${WORK}/fakebin/uname"
  PATH="${WORK}/fakebin:${PATH}"
}

# run_install plus extra command-line arguments.
run_install_args() {
  run env HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" \
    GA_DIR="${TARGET}" \
    GA_NO_RUN=1 \
    GA_FARM_CALL_LOG="${WORK}/farm-calls.log" \
    GA_INSTALL_SRC_BUNDLE="${RELEASE}/bundle.tar.gz" \
    GA_INSTALL_SRC_MANIFEST="${RELEASE}/manifest.json" \
    bash "${INSTALL_SH}" "$@"
}

@test "install: a release older than the installed version is refused (exit 21), nothing written" {
  fake_darwin
  build_release "1.4.0"
  run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  build_release "1.3.9"
  run_install
  [ "${status}" -eq 21 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'older than the installed version (1.4.0)'* ]] || return 1
  [[ "${output}" == *'--allow-downgrade'* ]] || return 1
  [[ "${output}" != *'Verifying per-file SHA-256'* ]] || return 1
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.4.0" ]] || return 1
}

@test "install: --allow-downgrade and GA_ALLOW_DOWNGRADE=1 both let an older release through" {
  fake_darwin
  build_release "2.0.0"
  run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  build_release "1.10.0"
  run_install_args --allow-downgrade
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'Downgrading'*'2.0.0 -> 1.10.0'* ]] || return 1
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.10.0" ]] || return 1

  build_release "1.9.0"
  GA_ALLOW_DOWNGRADE=1 run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "$(jq -r '.version' "${TARGET}/manifest.json")" == "1.9.0" ]] || return 1
}

@test "install: a newer release and a non-numeric version are not treated as downgrades" {
  fake_darwin
  build_release "1.2.0"
  run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  build_release "1.10.0"
  run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" != *'older than the installed version'* ]] || return 1
  build_release "nightly"
  run_install
  [ "${status}" -eq 0 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'downgrade check skipped'* ]] || return 1
}

@test "install: version ordering compares numeric parts and ignores a pre-release suffix" {
  local fn="${BATS_TEST_TMPDIR}/version-is-older.sh"
  awk '/^version_is_older\(\) \{/ { f = 1 } f { print } f && /^}/ { exit }' "${INSTALL_SH}" >"${fn}"
  [[ -s "${fn}" ]] || { echo "install.sh defines no version_is_older"; return 1; }
  # shellcheck source=/dev/null
  source "${fn}"
  version_is_older 1.9.0 1.10.0
  version_is_older 1.2 1.2.1
  version_is_older 0.9.9-rc1 1.0.0
  run version_is_older 1.10.0 1.9.0
  [ "${status}" -eq 1 ]
  run version_is_older 1.0.0 1.0.0-test
  [ "${status}" -eq 1 ]
  run version_is_older 1.0 1.0.0
  [ "${status}" -eq 1 ]
  run version_is_older nightly 1.0.0
  [ "${status}" -eq 2 ]
  run version_is_older 1.0.0 unknown
  [ "${status}" -eq 2 ]
}

@test "install: a bundle spine whose bytes differ from the manifest is refused before it is sourced" {
  fake_darwin
  build_release "1.0.0-test"
  # Replace the spine in the bundle with a script that would leave a marker if it ran.
  printf 'touch "%s"\n' "${WORK}/spine-ran" >"${SRC}/scripts/lib/apply-spine.sh"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"
  run_install
  [ "${status}" -eq 15 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'hash mismatch for the bundle'*'scripts/lib/apply-spine.sh'* ]] || return 1
  [ ! -e "${WORK}/spine-ran" ] || return 1
  [ ! -e "${TARGET}" ] || return 1
}

@test "install: a bundle path guard whose bytes differ from the manifest is refused before loading" {
  fake_darwin
  build_release "1.0.0-test"
  printf 'touch "%s"\n' "${WORK}/guard-ran" >"${SRC}/scripts/lib/path-guard.sh"
  tar -czf "${RELEASE}/bundle.tar.gz" -C "${SRC}" -T "${RELEASE}/filelist.txt"
  run_install
  [ "${status}" -eq 15 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'scripts/lib/path-guard.sh'* ]] || return 1
  [ ! -e "${WORK}/guard-ran" ] || return 1
  [ ! -e "${TARGET}" ] || return 1
}

@test "install: an unknown argument exits 22 before anything is fetched" {
  fake_darwin
  build_release "1.0.0-test"
  run_install_args --frobnicate
  [ "${status}" -eq 22 ] || { printf '%s\n' "${output}"; return 1; }
  [[ "${output}" == *'unknown argument: --frobnicate'* ]] || return 1
  [ ! -e "${TARGET}" ] || return 1
}
