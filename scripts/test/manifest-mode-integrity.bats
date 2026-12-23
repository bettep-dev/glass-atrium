#!/usr/bin/env bats
# manifest-mode-integrity.bats — FB-2 manifest mode integrity (D6 R1 apply-then-verify).
#
# CONTRACT UNDER TEST:
#   * generate-manifest.sh emits a modes map (path -> octal) covering EVERY
#     files[] entry, additive-inert to the pre-existing required-key shape gate
#     and the --check consumer (both-direction compat), with --check flagging
#     mode drift (chmod with unchanged content — invisible to the hash gate).
#   * install.sh converges every installed file on manifest.modes post-extract:
#     a mode-stripped bundle member lands executable (apply logged, then
#     verified); a modes-less manifest skips fail-open with ONE notice; a
#     malformed octal is a loud named failure (exit 19).
#   * update.sh: _update_agent_apply re-applies the mapped mode post-copy (the
#     plain-copy hole), and update_enforce_manifest_modes fixes + logs drift,
#     warn-skips missing targets, and notices ONCE on a modes-less manifest.
#
# STRATEGY: generator + installer are invoked DIRECTLY as commands (exec bit
# exercised — governing lesson from the shipped-inert incident). The generator
# runs from a COPY inside a throwaway fixture git repo (it resolves GA_ROOT from
# its own location); install.sh uses the GA_INSTALL_SRC_* local seams (no
# network). update.sh internals are driven through a DRIVER command that sources
# update.sh (update_main skipped when sourced — established suite pattern) and
# clears the inherited ERR trap. No ~/.claude or ~/.glass-atrium mutation.
#
# Every assertion is gated `|| return 1`.
#
# Run via: bats scripts/test/manifest-mode-integrity.bats
# Requires: bats 1.5+, git, jq, tar, bash 3.2+
bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

# Octal permission of a file — BSD stat (macOS) first, GNU coreutils fallback.
# Output-validated: GNU `stat -f` is FILESYSTEM status (exit 0, "?p" garbage for
# '%Lp'), so the exit code alone cannot select the right form.
mode_of() {
  local m
  m="$(stat -f '%Lp' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || m="$(stat -c '%a' "$1" 2>/dev/null || true)"
  [[ "${m}" =~ ^[0-7]{3,4}$ ]] || return 1
  printf '%s\n' "${m}"
}

setup() {
  command -v jq >/dev/null 2>&1 || skip "jq required"
  command -v git >/dev/null 2>&1 || skip "git required"
  command -v tar >/dev/null 2>&1 || skip "tar required"
  SANDBOX="$(mktemp -d -t ga-mode-integrity.XXXXXX)"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Throwaway git fixture holding a COPY of the generator (GA_ROOT = the fixture), one
# 755 hook + one 644 agent file, and the seed manifest the generator refuses to
# regenerate without. git index only — ls-files needs no commit.
make_gen_fixture() {
  FIX="${SANDBOX}/genfix"
  mkdir -p "${FIX}/scripts/lib" "${FIX}/hooks" "${FIX}/agents"
  cp -p -- "${GA}/scripts/generate-manifest.sh" "${FIX}/scripts/generate-manifest.sh"
  # the generator sources the spine (retired-map family bar) and the tracked-path
  # oracle and refuses (exit 7) without either, so the fixture root carries both.
  cp -p -- "${GA}/scripts/lib/apply-spine.sh" "${FIX}/scripts/lib/apply-spine.sh"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${FIX}/scripts/lib/path-guard.sh"
  cp -p -- "${GA}/scripts/lib/tracked-paths.sh" "${FIX}/scripts/lib/tracked-paths.sh"
  printf '#!/usr/bin/env bash\nprintf ok\n' >"${FIX}/hooks/probe.sh"
  chmod 755 "${FIX}/hooks/probe.sh"
  printf 'agent body\n' >"${FIX}/agents/a.md"
  chmod 644 "${FIX}/agents/a.md"
  printf '{"version":"0.0.0","files":["x"],"hashes":{}}\n' \
    >"${FIX}/manifest.json"
  git -C "${FIX}" init -q
  git -C "${FIX}" add hooks agents scripts
}

# Local release bundle + manifest for the GA_INSTALL_SRC_* seams. The bundled
# hook ships MODE-STRIPPED (644) while the manifest maps it 755 — the
# post-extract enforcement must close that gap. The `symlink` variant adds a
# mode-stripped target plus a link row pointing at it, the shape the real
# manifest carries: the link's own mode (macOS lrwxr-xr-x) can never equal the
# target mode the map records, so an enforcement without the link skip aborts.
# $1 = with-modes|no-modes|bad-octal|symlink.
make_install_fixture() {
  local variant="$1" h_probe h_launcher h_spine m_spine h_guard m_guard modes_json h_charter
  BUNDLE_ROOT="${SANDBOX}/bundle-root"
  GA_DIR_FIX="${SANDBOX}/ga-home"
  mkdir -p "${BUNDLE_ROOT}/hooks" "${BUNDLE_ROOT}/scripts/lib"
  printf '#!/usr/bin/env bash\nprintf mode-probe-ok\n' >"${BUNDLE_ROOT}/hooks/probe.sh"
  chmod 644 "${BUNDLE_ROOT}/hooks/probe.sh" # STRIPPED on purpose
  printf '#!/usr/bin/env bash\nexit 0\n' >"${BUNDLE_ROOT}/glass-atrium"
  chmod 755 "${BUNDLE_ROOT}/glass-atrium"
  cp -p -- "${GA}/scripts/lib/apply-spine.sh" "${BUNDLE_ROOT}/scripts/lib/apply-spine.sh"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${BUNDLE_ROOT}/scripts/lib/path-guard.sh"
  h_probe="$(shasum -a 256 "${BUNDLE_ROOT}/hooks/probe.sh" | awk '{print $1}')"
  h_launcher="$(shasum -a 256 "${BUNDLE_ROOT}/glass-atrium" | awk '{print $1}')"
  h_spine="$(shasum -a 256 "${BUNDLE_ROOT}/scripts/lib/apply-spine.sh" | awk '{print $1}')"
  m_spine="$(mode_of "${BUNDLE_ROOT}/scripts/lib/apply-spine.sh")"
  # install.sh → verify_bootstrap_libs wants a hash for every lib it loads before the apply
  h_guard="$(shasum -a 256 "${BUNDLE_ROOT}/scripts/lib/path-guard.sh" | awk '{print $1}')"
  m_guard="$(mode_of "${BUNDLE_ROOT}/scripts/lib/path-guard.sh")"
  h_charter=""
  if [[ "${variant}" == "symlink" ]]; then
    mkdir -p "${BUNDLE_ROOT}/agents" "${BUNDLE_ROOT}/rules"
    printf 'charter body\n' >"${BUNDLE_ROOT}/agents/charter.md"
    chmod 600 "${BUNDLE_ROOT}/agents/charter.md" # STRIPPED on purpose
    ln -sfn ../agents/charter.md "${BUNDLE_ROOT}/rules/charter.md"
    # shasum FOLLOWS the link, so both rows carry the target's content hash —
    # the shape generate-manifest.sh emits for a link row.
    h_charter="$(shasum -a 256 "${BUNDLE_ROOT}/agents/charter.md" | awk '{print $1}')"
  fi
  case "${variant}" in
    with-modes)
      modes_json="{\"glass-atrium\":\"755\",\"hooks/probe.sh\":\"755\",\"scripts/lib/apply-spine.sh\":\"${m_spine}\",\"scripts/lib/path-guard.sh\":\"${m_guard}\"}"
      ;;
    bad-octal)
      modes_json="{\"glass-atrium\":\"755\",\"hooks/probe.sh\":\"9zz\",\"scripts/lib/apply-spine.sh\":\"${m_spine}\",\"scripts/lib/path-guard.sh\":\"${m_guard}\"}"
      ;;
    no-modes)
      modes_json=""
      ;;
    symlink)
      # the link row maps the TARGET's mode — what generate-manifest.sh's
      # `stat -L` probe reads through the link
      modes_json="{\"glass-atrium\":\"755\",\"hooks/probe.sh\":\"755\",\"scripts/lib/apply-spine.sh\":\"${m_spine}\",\"scripts/lib/path-guard.sh\":\"${m_guard}\",\"agents/charter.md\":\"644\",\"rules/charter.md\":\"644\"}"
      ;;
  esac
  SRC_MANIFEST="${SANDBOX}/manifest.json"
  jq -n \
    --arg hp "${h_probe}" --arg hl "${h_launcher}" --arg hs "${h_spine}" --arg hg "${h_guard}" \
    '{version:"9.9.9",
      files:["glass-atrium","hooks/probe.sh","scripts/lib/apply-spine.sh","scripts/lib/path-guard.sh"],
      hashes:{"glass-atrium":$hl,"hooks/probe.sh":$hp,"scripts/lib/apply-spine.sh":$hs,"scripts/lib/path-guard.sh":$hg}}' \
    >"${SRC_MANIFEST}"
  if [[ -n "${h_charter}" ]]; then
    # target first so the staged link resolves at its own row's position
    jq --arg hc "${h_charter}" '
      .files += ["agents/charter.md", "rules/charter.md"]
      | .hashes += {"agents/charter.md": $hc, "rules/charter.md": $hc}' \
      "${SRC_MANIFEST}" >"${SRC_MANIFEST}.tmp"
    mv -f -- "${SRC_MANIFEST}.tmp" "${SRC_MANIFEST}"
  fi
  if [[ -n "${modes_json}" ]]; then
    jq --argjson m "${modes_json}" '. + {modes:$m}' "${SRC_MANIFEST}" >"${SRC_MANIFEST}.tmp"
    mv -f -- "${SRC_MANIFEST}.tmp" "${SRC_MANIFEST}"
  fi
  SRC_BUNDLE="${SANDBOX}/bundle.tar.gz"
  if [[ "${variant}" == "symlink" ]]; then
    # no -h/-L: tar archives the link AS a link, the shape the release ships
    tar -czf "${SRC_BUNDLE}" -C "${BUNDLE_ROOT}" glass-atrium hooks scripts agents rules
  else
    tar -czf "${SRC_BUNDLE}" -C "${BUNDLE_ROOT}" glass-atrium hooks scripts
  fi
}

# DRIVER command: source update.sh, clear the inherited ERR trap, assign the
# context globals from DRV_* env (top-level source resets them), run "$@".
make_update_driver() {
  DRIVER="${SANDBOX}/driver.sh"
  cat >"${DRIVER}" <<DRV
#!/usr/bin/env bash
set -uo pipefail
# update_main sources the spine at run time; a driver calling a single function
# has to supply it, and the mode step reads spine_is_merge_claimed_path.
source "${GA}/scripts/lib/apply-spine.sh"
source "${GA}/scripts/update.sh"
trap - ERR
_update_agent_install_root="\${DRV_ROOT:-}"
_update_modes_manifest="\${DRV_MODES_MANIFEST:-}"
"\$@"
DRV
  chmod 755 "${DRIVER}"
}

# --- generator -------------------------------------------------------------

@test "generator: modes map covers every files[] entry with on-disk octals" {
  make_gen_fixture
  run -0 "${FIX}/scripts/generate-manifest.sh"
  jq -e '
    . as $m
    | (.files | length) > 0
    and (.modes | type == "object")
    and ((.modes | length) == (.files | length))
    and all(.files[]; . as $f | $m.modes | has($f))
  ' "${FIX}/manifest.json" >/dev/null || return 1
  [ "$(jq -r '.modes["hooks/probe.sh"]' "${FIX}/manifest.json")" = "755" ] || return 1
  [ "$(jq -r '.modes["agents/a.md"]' "${FIX}/manifest.json")" = "644" ] || return 1
}

@test "generator: modes key inert to the pre-existing required-key gate and --check" {
  make_gen_fixture
  run -0 "${FIX}/scripts/generate-manifest.sh"
  # precondition: this IS a modes-bearing manifest (unsatisfiable pre-emission)
  jq -e '.modes | type == "object"' "${FIX}/manifest.json" >/dev/null || return 1
  # old-consumer required-key gate (pinned pre-modes shape) — additive key inert
  jq -e '
    (.version | type == "string")
    and (.files | type == "array" and length > 0)
    and (.hashes | type == "object")
    and ((.hashes | length) == (.files | length))
    and (.hashes | to_entries | all(.value | test("^[0-9a-f]{64}$")))
  ' "${FIX}/manifest.json" >/dev/null || return 1
  run -0 "${FIX}/scripts/generate-manifest.sh" --check
}

@test "generator --check: flags mode drift (chmod, content unchanged)" {
  make_gen_fixture
  run -0 "${FIX}/scripts/generate-manifest.sh"
  chmod 644 "${FIX}/hooks/probe.sh"
  run -1 "${FIX}/scripts/generate-manifest.sh" --check
  [[ "${output}" == *"MODE mismatch"* ]] || return 1
}

# --- install.sh ------------------------------------------------------------

# install.sh is a REPO-ONLY bootstrap (deliberately not a manifest bundle member), so a
# consumer install has no install target — skip there; PER-TEST (not setup-wide) because
# the generator/update tests target BUNDLED scripts and must keep running.
require_install_sh() {
  [[ -f "${GA}/install.sh" ]] || skip "install.sh absent (consumer install — repo-only bootstrap)"
}

@test "install: mode-stripped hook lands executable via apply-then-verify (direct command)" {
  require_install_sh
  make_install_fixture with-modes
  run -0 env GA_DIR="${GA_DIR_FIX}" GA_NO_RUN=1 \
    GA_INSTALL_SRC_MANIFEST="${SRC_MANIFEST}" GA_INSTALL_SRC_BUNDLE="${SRC_BUNDLE}" \
    "${GA}/install.sh"
  local install_out="${output}"
  [[ "${install_out}" == *"mode applied: hooks/probe.sh 644 -> 755"* ]] || return 1
  [ -x "${GA_DIR_FIX}/hooks/probe.sh" ] || return 1
  [ "$(mode_of "${GA_DIR_FIX}/hooks/probe.sh")" = "755" ] || return 1
  run -0 "${GA_DIR_FIX}/hooks/probe.sh"
  [ "${output}" = "mode-probe-ok" ] || return 1
}

@test "install: modes-less manifest skips fail-open with one notice" {
  require_install_sh
  make_install_fixture no-modes
  run -0 env GA_DIR="${GA_DIR_FIX}" GA_NO_RUN=1 \
    GA_INSTALL_SRC_MANIFEST="${SRC_MANIFEST}" GA_INSTALL_SRC_BUNDLE="${SRC_BUNDLE}" \
    "${GA}/install.sh"
  [ "$(grep -c 'no modes map' <<<"${output}")" -eq 1 ] || return 1
  # fail-open means SKIP: the stripped hook stays as the archive shipped it
  [ ! -x "${GA_DIR_FIX}/hooks/probe.sh" ] || return 1
}

@test "install: symlink mode row is skipped, link intact, target row converged" {
  require_install_sh
  make_install_fixture symlink
  run -0 env GA_DIR="${GA_DIR_FIX}" GA_NO_RUN=1 \
    GA_INSTALL_SRC_MANIFEST="${SRC_MANIFEST}" GA_INSTALL_SRC_BUNDLE="${SRC_BUNDLE}" \
    "${GA}/install.sh"
  local install_out="${output}"
  [[ "${install_out}" == *"mode row is a symlink (skipped, target reconciled on its own row): rules/charter.md"* ]] || return 1
  [[ "${install_out}" != *"post-apply mode mismatch"* ]] || return 1
  # the link survives as a link, and the row that carries the real mode converged
  [ -L "${GA_DIR_FIX}/rules/charter.md" ] || return 1
  [[ "${install_out}" == *"mode applied: agents/charter.md 600 -> 644"* ]] || return 1
  [ "$(mode_of "${GA_DIR_FIX}/agents/charter.md")" = "644" ] || return 1
  [ "$(cat "${GA_DIR_FIX}/rules/charter.md")" = "charter body" ] || return 1
}

@test "install: malformed octal in modes map is a loud named failure (exit 19)" {
  require_install_sh
  make_install_fixture bad-octal
  run -19 env GA_DIR="${GA_DIR_FIX}" GA_NO_RUN=1 \
    GA_INSTALL_SRC_MANIFEST="${SRC_MANIFEST}" GA_INSTALL_SRC_BUNDLE="${SRC_BUNDLE}" \
    "${GA}/install.sh"
  [[ "${output}" == *"not a valid octal mode"* ]] || return 1
}

@test "install: file_mode_octal settles the stat flavour, so enforce completes on GNU (PATH shim)" {
  require_install_sh
  [[ "$(uname -s)" == "Darwin" ]] || skip "the stat shim hands -c to the BSD stat at /usr/bin/stat"
  # GNU-emulating stat shim, faithful to a MEASURED GNU coreutils run:
  #   --version → exit 0 (what the discriminator keys on; BSD stat fails it)
  #   -f        → --file-system on GNU, so the STATFS BLOCK lands on STDOUT and
  #               the status is 1 only because '%Lp' is read as a missing PATH
  #   -c '%a'   → the real mode, delegated to the runner's own BSD stat
  # An exit-code-only `stat -f … || stat -c …` chain therefore concatenates the
  # block and the mode into a six-line value. The resulting damage is SILENT,
  # which is why this row asserts convergence rather than an exit code: the
  # `$((8#…))` that reads it sits inside an `if` CONDITION, where `set -e` is
  # suppressed, so the "invalid integer constant" error aborts nothing — the
  # comparison merely reads FALSE, every row is taken for already-correct, and
  # install exits 0 having converged nothing (verified: this row's assertions
  # are what go red, not its `run -0`). Pins the discriminate-before-spelling
  # contract on a macOS runner, the shape the update_file_mode_octal shim row
  # below already uses.
  make_install_fixture with-modes
  local shim="${SANDBOX}/gnu-shim"
  mkdir -p "${shim}"
  cat >"${shim}/stat" <<'SHIM'
#!/usr/bin/env bash
last=""
for a in "$@"; do last="${a}"; done
case "$1" in
  --version)
    printf 'stat (GNU coreutils) 9.1\n'
    exit 0
    ;;
  -f)
    printf '  File: "%s"\n' "${last}"
    printf '    ID: 0 Namelen: 255     Type: overlayfs\n'
    printf 'Block size: 4096       Fundamental block size: 4096\n'
    printf 'Blocks: Total: 1          Free: 1          Available: 1\n'
    printf 'Inodes: Total: 1          Free: 1\n'
    exit 1
    ;;
  -c)
    exec /usr/bin/stat -f '%Lp' -- "${last}"
    ;;
esac
exit 1
SHIM
  chmod 755 "${shim}/stat"
  run -0 env PATH="${shim}:${PATH}" GA_DIR="${GA_DIR_FIX}" GA_NO_RUN=1 \
    GA_INSTALL_SRC_MANIFEST="${SRC_MANIFEST}" GA_INSTALL_SRC_BUNDLE="${SRC_BUNDLE}" \
    "${GA}/install.sh"
  local install_out="${output}"
  # a SINGLE octal token was read for the known-mode file: the concatenated
  # statfs-plus-mode value could never render as one
  [[ "${install_out}" == *"mode applied: hooks/probe.sh 644 -> 755"* ]] || return 1
  [[ "${install_out}" != *"Block size"* ]] || return 1
  [[ "${install_out}" != *"invalid integer constant"* ]] || return 1
  # enforce_manifest_modes ran to COMPLETION rather than aborting: the row
  # converged and the run reached the no-run hint
  [ -x "${GA_DIR_FIX}/hooks/probe.sh" ] || return 1
  [ "$(mode_of "${GA_DIR_FIX}/hooks/probe.sh")" = "755" ] || return 1
}


# --- update.sh -------------------------------------------------------------

@test "update: _update_agent_apply re-applies the manifest mode post-copy" {
  make_update_driver
  local root="${SANDBOX}/root" cand="${SANDBOX}/cand.md" mm="${SANDBOX}/mm.json"
  mkdir -p "${root}/agents"
  printf 'merged body\n' >"${cand}"
  chmod 600 "${cand}" # mktemp-like candidate mode
  printf 'old\n' >"${root}/agents/a.md"
  chmod 600 "${root}/agents/a.md"
  jq -n '{modes:{"agents/a.md":"644"}}' >"${mm}"
  run -0 env DRV_ROOT="${root}" DRV_MODES_MANIFEST="${mm}" \
    "${DRIVER}" _update_agent_apply "${root}/agents/a.md" "${cand}"
  [ "$(cat "${root}/agents/a.md")" = "merged body" ] || return 1
  [ "$(mode_of "${root}/agents/a.md")" = "644" ] || return 1
}

@test "update: enforce fixes drift and logs the delta" {
  make_update_driver
  local root="${SANDBOX}/uroot" mm="${SANDBOX}/um.json"
  mkdir -p "${root}/hooks"
  printf '#!/usr/bin/env bash\nprintf u-ok\n' >"${root}/hooks/u.sh"
  chmod 644 "${root}/hooks/u.sh"
  jq -n '{files:[], hashes:{}, modes:{"hooks/u.sh":"755"}}' >"${mm}"
  run -0 "${DRIVER}" update_enforce_manifest_modes "${mm}" "${root}"
  [[ "${output}" == *"mode applied: hooks/u.sh 644 -> 755"* ]] || return 1
  [ "$(mode_of "${root}/hooks/u.sh")" = "755" ] || return 1
  run -0 "${root}/hooks/u.sh" # direct-command execution proof
  [ "${output}" = "u-ok" ] || return 1
}

@test "update: a byte-swap row with no file on disk is a loud failure" {
  # A row the deterministic sync owns reaches disk or the apply failed, so its
  # absence dies naming the row instead of warning past it.
  make_update_driver
  local root="${SANDBOX}/uroot" mm="${SANDBOX}/um.json"
  mkdir -p "${root}/hooks"
  jq -n '{files:[], hashes:{}, modes:{"hooks/ghost.sh":"755"}}' >"${mm}"
  run "${DRIVER}" update_enforce_manifest_modes "${mm}" "${root}"
  [ "$status" -ne 0 ] || return 1
  [[ "$output" == *"mode target missing on disk: hooks/ghost.sh"* ]] || return 1
}

@test "update: a merge-claimed agent row with no file on disk warns and continues" {
  # The merge declines a release-only agent ADD to the agent_lifecycle ceremony, so
  # its mode row has nothing to reconcile. Dying here would strand the run between
  # the swap and the version-of-record persist, and every later run would reach the
  # same row from the up-to-date early return. The row after it still reconciles.
  make_update_driver
  local root="${SANDBOX}/aroot" mm="${SANDBOX}/am.json"
  mkdir -p "${root}/agents" "${root}/hooks"
  printf 'body\n' >"${root}/agents/kept.md"
  chmod 600 "${root}/agents/kept.md"
  jq -n '{files:[], hashes:{},
          modes:{"agents/absent.md":"644","agents/kept.md":"644"}}' >"${mm}"
  run -0 "${DRIVER}" update_enforce_manifest_modes "${mm}" "${root}"
  [[ "${output}" == *"mode target missing on disk (the agent merge declined this body"* ]] || return 1
  [[ "${output}" == *"agents/absent.md"* ]] || return 1
  [[ "${output}" != *"FATAL"* ]] || return 1
  [ "$(mode_of "${root}/agents/kept.md")" = "644" ] || return 1
}

@test "update: update_file_mode_octal survives the GNU stat -f trap (PATH shim)" {
  # GNU-like stat shim: -f = FILESYSTEM status → exit 0 with "?p" garbage for
  # '%Lp' (the trap: an exit-code-only || fallback never fires); -c '%a' = a
  # valid file mode. Pins the probe-with-validation contract on macOS runners.
  make_update_driver
  local shim="${SANDBOX}/shim" target="${SANDBOX}/probe-target"
  mkdir -p "${shim}"
  printf 'x\n' >"${target}"
  cat >"${shim}/stat" <<'SHIM'
#!/usr/bin/env bash
case "$1" in
  -f) printf '?p\n'; exit 0 ;;
  -c) printf '750\n'; exit 0 ;;
  *) exit 1 ;;
esac
SHIM
  chmod 755 "${shim}/stat"
  run -0 env PATH="${shim}:${PATH}" "${DRIVER}" update_file_mode_octal "${target}"
  [ "${output}" = "750" ] || return 1
}

@test "update: update_file_mode_octal loud-fails when both stat probes are invalid" {
  make_update_driver
  local shim="${SANDBOX}/shim-bad" target="${SANDBOX}/probe-target-bad"
  mkdir -p "${shim}"
  printf 'x\n' >"${target}"
  printf '#!/usr/bin/env bash\nprintf "garbage\\n"\nexit 0\n' >"${shim}/stat"
  chmod 755 "${shim}/stat"
  run -1 env PATH="${shim}:${PATH}" "${DRIVER}" update_file_mode_octal "${target}"
  [[ "${output}" == *"cannot read a valid octal mode"* ]] || return 1
}

@test "update: modes-less manifest notices once and returns 0" {
  make_update_driver
  printf '{"files":[],"hashes":{}}\n' >"${SANDBOX}/old.json"
  run -0 "${DRIVER}" update_enforce_manifest_modes "${SANDBOX}/old.json" "${SANDBOX}"
  [ "$(grep -c 'no modes map' <<<"${output}")" -eq 1 ] || return 1
}

@test "update: update_run wires post-landing enforcement on both exit paths" {
  # wiring pin: one enforcement call after each update_finalize_merge_and_anchors
  # site (already-up-to-date, full-apply) — behavior rows above cover the
  # function; this pins the call sites.
  [ "$(grep -c 'update_enforce_manifest_modes "${manifest}" "${root}"' \
    "${GA}/scripts/update.sh")" -eq 2 ] || return 1
}

@test "teardown succeeds silently when setup skipped before creating the temp dir" {
  local saved="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${saved}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a temp dir failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a temp dir wrote: ${output}" >&2
    return 1
  }
}
