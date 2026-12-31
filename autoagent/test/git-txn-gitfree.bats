#!/usr/bin/env bats
# lib/git-txn.sh — git-FREE file-copy transaction suite (P1-T1). Pins the new
# before-image -> apply -> verify -> (leave | atomic restore) transaction and the
# remapped GIT_TXN_RC outcomes:
#   GIT_TXN_OK                 → applied bytes stay, before-image left in backup dir
#   GIT_TXN_BACKUP_CAPTURE_FAIL→ capture aborts BEFORE apply, target untouched
#   GIT_TXN_APPLY_REGEN        → apply cb rc 3 → no bytes, target unchanged
#   GIT_TXN_APPLY_FAIL         → apply cb rc !=0,3 OR multi-file diff → target holds its pre-apply bytes
#   GIT_TXN_VERIFY_FAIL        → verify cb fails → target restored byte-for-byte
# Also pins: the "set -e contract" (git_txn_apply returns 0 on every HANDLED
# outcome), the wrong-arity / non-function-callback loud-fail (NON-zero return),
# the atomic temp+rename restore (inode changes → no in-place truncate-write),
# the single-file scope guard, and the GIT_TXN_BEFORE_IMAGE output contract
# (reset "" at entry; the captured anchor path published BEFORE the verify
# callback runs — incl. the symlink-target agent-file scenario).
#
# Run via: bats autoagent/test/git-txn-gitfree.bats
# Requires: bats >= 1.5.0, bash 3.2+
#
# MECHANICAL git-free PROOF: a PATH-front `git` shim delegates ONLY `git apply` to
# real git and HARD-FAILS every other git subcommand. The shim is active for ALL
# tests, so if the lib made ANY non-apply git call the corresponding test would
# break. The fixture tree is NOT a git repo — the transaction must run without one.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
LIB="${GA}/autoagent/lib/git-txn.sh"

setup() {
  [[ -f "${LIB}" ]] || skip "git-txn.sh not found: ${LIB}"

  # Resolve the REAL git BEFORE we mask $PATH with the allow-only-apply shim.
  REAL_GIT="$(command -v git)"

  # pwd -P resolves /var -> /private/var so sibling-temp rename stays same-FS.
  WORK="$(mktemp -d -t git-txn-gitfree.XXXXXX)"
  WORK="$(cd -- "${WORK:?}" && pwd -P)"
  INSTALL_ROOT="${WORK}/tree"
  TARGET="${INSTALL_ROOT}/probe.md"
  BACKUP_DIR="${WORK}/agents-bak/2026-07-01_p42"
  mkdir -p -- "${INSTALL_ROOT}"

  # Fixture target content + a pristine snapshot for byte-for-byte comparison.
  printf '%s\n' '# Probe Agent' 'original line' >"${TARGET}"
  PRISTINE="${WORK}/pristine.md"
  cp -p -- "${TARGET}" "${PRISTINE}"

  # git shim: allow ONLY `git apply`, hard-fail everything else.
  mkdir -p -- "${WORK}/bin"
  cat >"${WORK}/bin/git" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == "apply" ]]; then
  exec "${REAL_GIT}" "\$@"
fi
printf 'git-shim: BLOCKED non-apply git subcommand: %s\n' "\$1" >&2
exit 97
EOF
  chmod +x "${WORK}/bin/git"
  PATH="${WORK}/bin:${PATH}"

  # shellcheck source=/dev/null
  source "${LIB}"
}

teardown() {
  # here, not at file level: a file-level guard would mask git-txn.sh failing to load its own
  # shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
  source "${GA}/scripts/lib/path-guard.sh"
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# -- Injected callback stubs. The lib calls apply_fn target diff label diff_target
#    and verify_fn target. ------------------------------------------------------
_apply_ok() {
  printf '%s\n' 'inserted line' >>"$1"
  return 0
}
_apply_regen() { return 3; }
_apply_malformed() { return 1; }
_verify_ok() { return 0; }
_verify_fail() { return 1; }
_verify_recorded() { : >"${WORK}/verify.called"; }

# _verify_anchor_probe — verify cb pinning the GIT_TXN_BEFORE_IMAGE output
#    contract MID-transaction: records the path it saw, then fails unless the
#    published anchor is non-empty, readable, and holds the PRE-apply bytes.
_verify_anchor_probe() {
  printf '%s\n' "${GIT_TXN_BEFORE_IMAGE:-}" >"${WORK}/anchor.seen"
  [[ -n "${GIT_TXN_BEFORE_IMAGE:-}" && -r "${GIT_TXN_BEFORE_IMAGE}" ]] || return 1
  cmp -s "${PRISTINE}" "${GIT_TXN_BEFORE_IMAGE}"
}

# _apply_via_gitapply — apply the diff through REAL `git apply` (via the shim), in
#    a NON-git tree. Proves `git apply` is the ONLY git call the transaction path
#    ever makes and that it works with no worktree.
_apply_via_gitapply() {
  local target="$1" diff="$2"
  local dir tmp rc
  dir="$(dirname -- "${target}")"
  tmp="$(mktemp -t git-txn-diff.XXXXXX)"
  printf '%s\n' "${diff}" >"${tmp}"
  (cd "${dir}" && git apply --recount --whitespace=nowarn "${tmp}")
  rc=$?
  if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
  return "${rc}"
}

# inode number — BSD stat first, GNU fallback. Output-validated: GNU `stat -f` is
# filesystem status (statfs block on stdout), so the exit code alone cannot select
# the right form.
_inode_of() {
  local ino
  ino="$(stat -f '%i' "$1" 2>/dev/null || true)"
  [[ "${ino}" =~ ^[0-9]+$ ]] || ino="$(stat -c '%i' "$1" 2>/dev/null || true)"
  [[ "${ino}" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "${ino}"
}

# copy_shipped_function FILE NAME — write the function NAME as FILE ships it to ${WORK}/NAME.sh.
copy_shipped_function() {
  awk -v head="$2() {" '$0 == head { f = 1 } f { print } f && /^}/ { exit }' "${GA}/$1" >"${WORK}/$2.sh"
  [[ -s "${WORK}/$2.sh" ]] || {
    echo "could not copy $2 from $1" >&2
    return 1
  }
}

# build_long_bodies — a target and a merge candidate that both pass the 1024-byte limit of a cut write.
build_long_bodies() {
  seq -f 'local body line %05g' 1 200 >"${TARGET}"
  cp -p -- "${TARGET}" "${PRISTINE}"
  CANDIDATE="${WORK}/candidate.md"
  seq -f 'merged body line %05g' 1 200 >"${CANDIDATE}"
}

# The updater's own callback, failing after it wrote. A file size limit stands in for a full disk: with
# the signal ignored, the write past it fails the way it does without space. Each keeps what it left.
_apply_copy_cut() {
  local rc=0
  (trap '' XFSZ && ulimit -f 1 && _update_agent_apply "$@") || rc=$?
  cp -- "$1" "${WORK}/as-left"
  return "${rc}"
}
_apply_mode_refused() {
  local rc=0
  (
    chmod() { return 1; }
    _update_agent_apply "$@"
  ) || rc=$?
  cp -- "$1" "${WORK}/as-left"
  return "${rc}"
}

# apply_to_body BODY — a target holding BODY, then one landed transaction into the shared backup dir.
apply_to_body() {
  printf '%s\n' "$1" >"${TARGET}"
  git_txn_apply "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"
  [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]]
}

# ---------------------------------------------------------------------------
# (1) success leaves the applied content, before-image captured
# ---------------------------------------------------------------------------
@test "OK: success leaves applied bytes and captures the before-image" {
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ] # bare-call-safe (set -e) contract
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}" # applied bytes remain
  [ -f "${BACKUP_DIR}/probe.md.bak" ] # before-image in caller backup dir
  # before-image holds the PRE-apply content (captured before apply ran)
  cmp -s "${PRISTINE}" "${BACKUP_DIR}/probe.md.bak"
}

# ---------------------------------------------------------------------------
# (2) success via REAL `git apply` — git-free proof (only apply reaches git)
# ---------------------------------------------------------------------------
@test "OK: transaction completes with a real git-apply callback in a NON-git tree" {
  local diff
  diff="$(printf '%s\n' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,2 +1,3 @@' \
    ' # Probe Agent' ' original line' '+inserted line')"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${diff}" \
    "${BACKUP_DIR}" _apply_via_gitapply _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (3) verify-fail restores the target byte-for-byte from the before-image
# ---------------------------------------------------------------------------
@test "VERIFY_FAIL: verify failure restores the target byte-for-byte" {
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_fail "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_VERIFY_FAIL}" ]
  # target === pristine pre-apply content, byte for byte
  cmp -s "${PRISTINE}" "${TARGET}"
  ! grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (4) atomicity regression: restore swaps via rename (inode changes), never
#     an in-place truncate-write. A crash between write and rename therefore
#     cannot leave the target truncated.
# ---------------------------------------------------------------------------
@test "VERIFY_FAIL: restore is an atomic rename (target inode changes)" {
  local ino_before ino_after
  ino_before="$(_inode_of "${TARGET}")"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_fail "lbl" "${TARGET}"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_VERIFY_FAIL}" ]
  ino_after="$(_inode_of "${TARGET}")"
  [ -n "${ino_before}" ]
  [ -n "${ino_after}" ]
  [ "${ino_before}" != "${ino_after}" ] # rename swapped a fresh file in
  # no leftover rollback temp beside the target
  ! ls "${TARGET}".rollback.* >/dev/null 2>&1
}

@test "_inode_of reads one inode number under a GNU stat whose -f prints a statfs block (PATH shim)" {
  # GNU stat: -f is --file-system → statfs block on stdout, exit 1 ('%i' read as a
  # missing path); its free counts can differ between two calls on the same inode.
  local shim="${WORK}/gnu-shim"
  mkdir -p "${shim}"
  cat >"${shim}/stat" <<'SHIM'
#!/usr/bin/env bash
case "$1" in
  -f)
    printf '  File: "%s"\n' "${3:-}"
    printf '    ID: 0 Namelen: 255     Type: overlayfs\n'
    printf 'Blocks: Total: 1          Free: 1          Available: 1\n'
    exit 1
    ;;
  -c) printf '4242\n' ;;
  *) exit 1 ;;
esac
SHIM
  chmod 755 "${shim}/stat"
  PATH="${shim}:${PATH}" run _inode_of "${TARGET}"
  [[ "${status}" -eq 0 && "${output}" == "4242" ]] || {
    echo "${output}"
    return 1
  }
}

# ---------------------------------------------------------------------------
# (5) apply rc 3 → APPLY_REGEN, no bytes written, target unchanged
# ---------------------------------------------------------------------------
@test "APPLY_REGEN: apply rc 3 leaves the target unchanged (no bytes)" {
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_regen _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_REGEN}" ]
  cmp -s "${PRISTINE}" "${TARGET}"
}

# ---------------------------------------------------------------------------
# (6) apply rc !=0,3 (malformed) → APPLY_FAIL, target unchanged
# ---------------------------------------------------------------------------
@test "APPLY_FAIL: malformed apply (rc 1) leaves the target unchanged and unwritten" {
  local ino_before
  ino_before="$(_inode_of "${TARGET}")"
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_malformed _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}"
  [ -n "${ino_before}" ]
  [ "$(_inode_of "${TARGET}")" = "${ino_before}" ] # equal bytes → no rename over it
}

# ---------------------------------------------------------------------------
# (6b) apply rc !=0,3 after the callback wrote → the target is put back
# ---------------------------------------------------------------------------
@test "APPLY_FAIL: a target the updater's callback changed before it failed holds its pre-apply bytes again, and verify never runs" {
  local row name callback
  copy_shipped_function scripts/update.sh _update_agent_apply
  # shellcheck source=/dev/null
  source "${WORK}/_update_agent_apply.sh"
  _update_agent_install_root="${INSTALL_ROOT}"
  _update_modes_manifest="${WORK}/modes.json"
  printf '%s\n' '{"modes":{"probe.md":"644"}}' >"${_update_modes_manifest}"

  for row in 'the copy is cut short|_apply_copy_cut' 'the copy is whole, its mode change fails|_apply_mode_refused'; do
    name="${row%%|*}"
    callback="${row##*|}"
    build_long_bodies
    GIT_TXN_RC=999
    git_txn_apply \
      "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${CANDIDATE}" \
      "${BACKUP_DIR}" "${callback}" _verify_recorded "lbl" "${TARGET}"

    if cmp -s "${PRISTINE}" "${WORK}/as-left"; then
      echo "${name}: fixture: the callback changed nothing"
      return 1
    fi
    [[ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" && ! -e "${WORK}/verify.called" ]] || {
      echo "${name}: GIT_TXN_RC=${GIT_TXN_RC}, or verify ran"
      return 1
    }
    cmp -- "${PRISTINE}" "${TARGET}" || {
      echo "${name}: the target was not put back"
      return 1
    }
  done
}

# The daemon undoes this one itself, from its journal: daemon-apply-landing-zone.bats holds that half.
@test "APPLY_REGEN: a write of the daemon's callback that is cut short keeps its outcome, and the published before-image holds the pre-apply bytes" {
  build_long_bodies
  copy_shipped_function autoagent/daemon-apply.sh apply_diff
  # Its git call carries -C, which the shim refuses → the real git for this one.
  PATH="${PATH#"${WORK}/bin:"}" run bash -c '
    set -Eeuo pipefail
    source "$1"
    source "$2"
    GIT_ROOT="$3" GIT_PATHSPEC="tree/" DIFF_SHAPE_PY="$4" APPLY_STRATEGY=""
    _APPLY_DIR_ARGS=("--directory=tree")
    delete_scratch_files() { command rm -f -- "$@"; } # GA-RM[unvalidatable]: a stub of the guarded helper in daemon-apply.sh; its operands are an argument list, never one variable
    diff_shape_violation() { return 0; }
    emit_log() { :; }
    ts_now_json() { :; }
    json_escape() { cat >/dev/null; }
    apply_cut() { (trap "" XFSZ && ulimit -f 1 && apply_diff "$@"); }
    verify_never() { echo "verify ran"; }
    diff="$(printf "%s\n" "--- a/probe.md" "+++ b/probe.md" "@@ -1,2 +1,3 @@" \
      " local body line 00001" "+inserted line" " local body line 00002")"
    git_txn_apply "$3/tree" "$5" "$5" "${diff}" "$6" apply_cut verify_never
    printf "rc=%s image=%s\n" "${GIT_TXN_RC}" "${GIT_TXN_BEFORE_IMAGE}"
  ' _ "${LIB}" "${WORK}/apply_diff.sh" "${WORK}" \
    "${GA}/autoagent/daemon_cycle_parts/diff_shape.py" "${TARGET}" "${BACKUP_DIR}"

  [[ "${status}" -eq 0 && "${output}" != *"verify ran"* &&
    "${output}" == *"rc=${GIT_TXN_APPLY_REGEN} image=${BACKUP_DIR}/probe.md.bak" ]] || {
    echo "${output}"
    return 1
  }
  if cmp -s "${PRISTINE}" "${TARGET}"; then
    echo "fixture: the callback changed nothing: ${output}"
    return 1
  fi
  cmp -- "${PRISTINE}" "${BACKUP_DIR}/probe.md.bak"
}

# ---------------------------------------------------------------------------
# (7) single-file scope guard rejects a multi-file diff BEFORE any apply
# ---------------------------------------------------------------------------
@test "APPLY_FAIL: multi-file diff is rejected by the single-file guard, no apply" {
  local multi
  multi="$(printf '%s\n' \
    '--- a/foo.md' '+++ b/foo.md' '@@ -1 +1,2 @@' ' x' '+y' \
    '--- a/bar.md' '+++ b/bar.md' '@@ -1 +1,2 @@' ' a' '+b')"

  GIT_TXN_RC=999
  # _apply_ok would append 'inserted line' IF ever called — assert it is NOT.
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${multi}" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}" # apply never ran
  ! grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (7b) DF-1: a diff whose '+++' header basename mismatches the transaction target
#      is refused BEFORE any apply — the wrong-file-mutation guard. Without it a
#      '+++ b/other.md' diff would mutate another agent body while the before-
#      image/verify (bound to THIS target) pass vacuously.
# ---------------------------------------------------------------------------
@test "APPLY_FAIL: mismatched-header diff is refused before apply (wrong-file guard)" {
  local wrong
  wrong="$(printf '%s\n' \
    '--- a/other.md' '+++ b/other.md' '@@ -1,2 +1,3 @@' \
    ' # Probe Agent' ' original line' '+inserted line')"

  GIT_TXN_RC=999
  # _apply_ok would append 'inserted line' IF ever called — assert it is NOT.
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${wrong}" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}"      # apply never ran, target untouched
  [ ! -f "${BACKUP_DIR}/probe.md.bak" ] # rejected before before-image capture
}

# ---------------------------------------------------------------------------
# (7c) DF-1: a MATCHED '+++' header basename proceeds unchanged (no false reject).
# ---------------------------------------------------------------------------
@test "OK: matched-header diff proceeds unchanged (basename guard passes)" {
  local matched
  matched="$(printf '%s\n' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,2 +1,3 @@' \
    ' # Probe Agent' ' original line' '+inserted line')"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${matched}" \
    "${BACKUP_DIR}" _apply_via_gitapply _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (7d) DF-1: a header-LESS append-only fragment (Strategy B) asserts no target,
#      so the basename guard passes it (empty basename → not a mismatch).
# ---------------------------------------------------------------------------
@test "OK: header-less fragment passes the basename guard (no +++ header)" {
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (7e) Orphan-header guard. The count guard wants an adjacent '--- ' -> '+++ '
#      pair and the basename guard reads the FIRST '+++ ' line; a lone
#      '+++ b/<target>' ahead of the real pair satisfies both while the patch
#      reader takes the real pair — another file, outside the before-image and
#      outside verify. Refused BEFORE any apply.
# ---------------------------------------------------------------------------
@test "APPLY_FAIL: a decoy '+++' line ahead of the real header pair is refused before apply (orphan-header guard)" {
  local decoy
  decoy="$(printf '%s\n' \
    '+++ b/probe.md' \
    '--- a/victim.md' '+++ b/victim.md' '@@ -1 +1,2 @@' ' x' '+y')"

  # The precondition this guard exists for: both older guards read the decoy as fine.
  [ "$(_git_txn_count_file_headers "${decoy}")" -eq 1 ]
  [ "$(_git_txn_diff_header_basename "${decoy}")" = "probe.md" ]

  GIT_TXN_RC=999
  # Called bare, not under `run`: GIT_TXN_RC is a global a subshell would lose.
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${decoy}" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}" 2>"${WORK}/stderr"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}" # apply never ran
  grep -q 'orphan file-header' "${WORK}/stderr"
}

@test "APPLY_FAIL: a lone '--- ' line ahead of the real header pair is refused the same way" {
  local decoy
  decoy="$(printf '%s\n' \
    '--- a/victim.md' 'some prose' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1 +1,2 @@' ' x' '+y')"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${decoy}" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}" 2>/dev/null

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_APPLY_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}"
}

@test "orphan-header count: hunk-body content lines, git-format preambles and non-diff slots read 0" {
  # A removed '-- rule' line and an added '++ note' line are BODY lines inside a hunk.
  local body_lines
  body_lines="$(printf '%s\n' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,3 @@' ' # Probe Agent' '--- rule' ' keep' '+++ note')"
  [ "$(_git_txn_count_orphan_headers "${body_lines}")" -eq 0 ]

  local git_format
  git_format="$(printf '%s\n' \
    'diff --git a/probe.md b/probe.md' 'index 1111111..2222222 100644' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1 +1,2 @@' ' x' '+y')"
  [ "$(_git_txn_count_orphan_headers "${git_format}")" -eq 0 ]

  # The updater passes a candidate PATH in the diff slot; a header-less fragment has no header.
  [ "$(_git_txn_count_orphan_headers "/tmp/candidate/probe.md")" -eq 0 ]
  [ "$(_git_txn_count_orphan_headers "+appended line")" -eq 0 ]

  # And the two decoy shapes read 1 each.
  [ "$(_git_txn_count_orphan_headers "$(printf '%s\n' '+++ b/a.md' '--- a/b.md' '+++ b/b.md' '@@ -1 +1 @@')")" -eq 1 ]
  [ "$(_git_txn_count_orphan_headers "$(printf '%s\n' '--- a/b.md' '+++ b/b.md' '@@ -1 +1 @@' ' x' 'diff --git a/c b/c' '+++ b/c')")" -eq 1 ]
}

@test "OK: a well-formed diff with a '--- ' content line in its hunk body still proceeds" {
  local diff
  diff="$(printf '%s\n' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,2 +1,2 @@' ' # Probe Agent' '--- rule' '+new line')"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "${diff}" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}"
}

# Protects git_txn_apply's caller under errexit: the header read must not exit 141 (SIGPIPE) on a large diff.
# The diff is built inside the driver — passing it through argv or env could hit E2BIG on Linux.
@test "header basename read keeps rc 0 under strict mode for a diff larger than the pipe buffer" {
  run bash -c '
    set -Eeuo pipefail
    source "$1"
    printf -v nl "\n"
    body="+$(printf "%080d" 0)"
    for _ in {1..12}; do body="${body}${nl}${body}"; done
    diff="--- a/probe.md${nl}+++ b/probe.md${nl}@@ -1 +1,4096 @@${nl}${body}"
    basename="$(_git_txn_diff_header_basename "${diff}")"
    printf "%s\n" "${basename}"
  ' _ "${LIB}"

  [ "${status}" -eq 0 ] || { echo "${output}"; return 1; }
  [ "${output}" = "probe.md" ]
}

# Protects daemon-apply's bare git_txn_apply call under errexit: a large diff reaches its OK outcome, never a 141 abort.
@test "git_txn_apply reaches OK under strict mode for a diff larger than the pipe buffer" {
  run bash -c '
    set -Eeuo pipefail
    source "$1"
    _apply_append() { printf "%s\n" "inserted line" >>"$1"; }
    _verify_pass() { return 0; }
    printf -v nl "\n"
    body="+$(printf "%080d" 0)"
    for _ in {1..12}; do body="${body}${nl}${body}"; done
    diff="--- a/probe.md${nl}+++ b/probe.md${nl}@@ -1 +1,4096 @@${nl}${body}"
    git_txn_apply "$2" "$3" "$3" "${diff}" "$4" _apply_append _verify_pass
    printf "rc=%s\n" "${GIT_TXN_RC}"
  ' _ "${LIB}" "${INSTALL_ROOT}" "${TARGET}" "${BACKUP_DIR}"

  [ "${status}" -eq 0 ] || { echo "${output}"; return 1; }
  [ "${output}" = "rc=${GIT_TXN_OK}" ]
  grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (8) before-image capture failure aborts BEFORE apply → BACKUP_CAPTURE_FAIL
# ---------------------------------------------------------------------------
@test "BACKUP_CAPTURE_FAIL: uncreatable backup dir aborts before apply" {
  # A regular FILE where the backup dir's parent must be → mkdir -p fails.
  local blocker="${WORK}/blocker"
  : >"${blocker}"
  local bad_backup="${blocker}/p42"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${bad_backup}" _apply_ok _verify_ok "lbl" "${TARGET}"
  local fn_status=$?

  [ "${fn_status}" -eq 0 ]
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_BACKUP_CAPTURE_FAIL}" ]
  cmp -s "${PRISTINE}" "${TARGET}" # apply never ran
  ! grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (9) before-image is written into the caller-provided backup dir (explicit)
# ---------------------------------------------------------------------------
@test "before-image lands at BACKUP_DIR/<name>.bak with pre-apply bytes" {
  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  [ -f "${BACKUP_DIR}/probe.md.bak" ]
  cmp -s "${PRISTINE}" "${BACKUP_DIR}/probe.md.bak"
}

# ---------------------------------------------------------------------------
# (9a) a before-image an earlier transaction left there is never copied over
# ---------------------------------------------------------------------------
@test "a second transaction into the same backup dir uses an equal before-image again and never copies over another one" {
  # equal bytes: the one image stands for both
  apply_to_body '# First body'
  apply_to_body '# First body'
  [ "$(cat "${BACKUP_DIR}/probe.md.bak")" = '# First body' ]
  [ ! -e "${BACKUP_DIR}/probe.md.bak.1" ]

  # other bytes: each image keeps its own, the current one under the name every reader uses
  apply_to_body '# Second body'
  apply_to_body '# Third body'
  [ "$(cat "${BACKUP_DIR}/probe.md.bak.1")" = '# First body' ]
  [ "$(cat "${BACKUP_DIR}/probe.md.bak.2")" = '# Second body' ]
  [ "$(cat "${BACKUP_DIR}/probe.md.bak")" = '# Third body' ]
  [ "${GIT_TXN_BEFORE_IMAGE}" = "${BACKUP_DIR}/probe.md.bak" ]
}

@test "BACKUP_CAPTURE_FAIL: an earlier before-image that cannot be set aside aborts before apply" {
  mkdir -p -- "${BACKUP_DIR}"
  printf '%s\n' '# Earlier body' >"${BACKUP_DIR}/probe.md.bak"
  printf '%s\n' '#!/bin/sh' 'exit 1' >"${WORK}/bin/mv"
  chmod +x "${WORK}/bin/mv"
  git_txn_apply "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_ok "lbl" "${TARGET}"
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_BACKUP_CAPTURE_FAIL}" ]
  cmp -- "${PRISTINE}" "${TARGET}"
  [ "$(cat "${BACKUP_DIR}/probe.md.bak")" = '# Earlier body' ]
}

# ---------------------------------------------------------------------------
# (9b) output contract: GIT_TXN_BEFORE_IMAGE publishes the captured anchor path
#      BEFORE the verify callback runs, so the verify predicate reads the exact
#      captured path instead of re-deriving <backup_dir>/<basename>.bak by
#      convention (a dual derivation that can silently drift).
# ---------------------------------------------------------------------------
@test "GIT_TXN_BEFORE_IMAGE: captured anchor published before verify runs" {
  GIT_TXN_RC=999
  GIT_TXN_BEFORE_IMAGE="stale-from-a-previous-txn"
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_anchor_probe "lbl" "${TARGET}"

  # OK proves the probe SAW a readable pre-apply anchor mid-verify.
  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  [ "${GIT_TXN_BEFORE_IMAGE}" = "${BACKUP_DIR}/probe.md.bak" ]
  [ "$(cat "${WORK}/anchor.seen")" = "${BACKUP_DIR}/probe.md.bak" ]
}

# ---------------------------------------------------------------------------
# (9c) symlink target (facade → real, the agent-file scenario): capture keys on
#      the RESOLVED real_target, and the published anchor stays readable inside
#      the verify callback.
# ---------------------------------------------------------------------------
@test "GIT_TXN_BEFORE_IMAGE: anchor readable inside verify for a SYMLINK target" {
  local facade="${WORK}/facade"
  mkdir -p -- "${facade}"
  ln -s "${TARGET}" "${facade}/probe.md"

  GIT_TXN_RC=999
  git_txn_apply \
    "${INSTALL_ROOT}" "${facade}/probe.md" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" _apply_ok _verify_anchor_probe "lbl" "${facade}/probe.md"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_OK}" ]
  # capture keyed on the resolved real target's basename, pre-apply bytes intact
  [ "${GIT_TXN_BEFORE_IMAGE}" = "${BACKUP_DIR}/probe.md.bak" ]
  cmp -s "${PRISTINE}" "${BACKUP_DIR}/probe.md.bak"
  # the apply wrote THROUGH the symlink onto the real file
  grep -q 'inserted line' "${TARGET}"
}

# ---------------------------------------------------------------------------
# (9d) stale-value reset: "" at entry, so a capture-fail transaction leaves no
#      previous transaction's anchor for verify to consume.
# ---------------------------------------------------------------------------
@test "GIT_TXN_BEFORE_IMAGE: reset to empty at entry (capture-fail leaves no stale anchor)" {
  local blocker="${WORK}/blocker-9d"
  : >"${blocker}"

  GIT_TXN_RC=999
  GIT_TXN_BEFORE_IMAGE="stale-from-a-previous-txn"
  git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${blocker}/p43" _apply_ok _verify_ok "lbl" "${TARGET}"

  [ "${GIT_TXN_RC}" -eq "${GIT_TXN_BACKUP_CAPTURE_FAIL}" ]
  [ -z "${GIT_TXN_BEFORE_IMAGE}" ]
}

# ---------------------------------------------------------------------------
# (10) wrong-arity loud-fail — NON-zero return (contract violation)
# ---------------------------------------------------------------------------
@test "arity guard: too few args returns non-zero (loud-fail)" {
  run git_txn_apply "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" "${BACKUP_DIR}" _apply_ok
  [ "${status}" -ne 0 ]
}

@test "arity guard: old 10-arg shape returns non-zero (loud-fail)" {
  run git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "wip msg" "apply msg" _apply_ok _verify_ok "lbl" "${TARGET}"
  [ "${status}" -ne 0 ]
}

# ---------------------------------------------------------------------------
# (11) non-function callback loud-fail — NON-zero return (shape violation)
# ---------------------------------------------------------------------------
@test "shape guard: a non-function apply_fn returns non-zero (loud-fail)" {
  run git_txn_apply \
    "${INSTALL_ROOT}" "${TARGET}" "${TARGET}" "the-diff" \
    "${BACKUP_DIR}" not_a_function _verify_ok "lbl" "${TARGET}"
  [ "${status}" -ne 0 ]
}

# ---------------------------------------------------------------------------
# (12) static git-free proof: no non-apply git subcommand in the transaction
#      lib OR its two callers (daemon-apply.sh, update.sh). The optional
#      `-C <dir>` alternative catches the daemon's `git -C <root> <sub>` call
#      shape — `git apply` is the ONLY sanctioned invocation. The tree keeps
#      comments clean of these tokens too, so no comment-stripping is needed.
# ---------------------------------------------------------------------------
@test "static: git-txn.sh, daemon-apply.sh, update.sh contain no non-apply git subcommand" {
  local daemon="${GA}/autoagent/daemon-apply.sh"
  local update="${GA}/scripts/update.sh"
  [[ -f "${daemon}" ]]
  [[ -f "${update}" ]]
  run grep -nE 'git +(-C +[^ ]+ +)?(commit|checkout|reset|stash|rev-parse|switch|symbolic-ref|status)' \
    "${LIB}" "${daemon}" "${update}"
  [ "${status}" -ne 0 ] # grep finds nothing → non-zero
}

# ---------------------------------------------------------------------------
# (13) static no-guard-migration proof: the shared transaction lib invokes
#      neither pre-apply assert the daemon owns, and carries no create-shaped
#      branch — which is what keeps the updater's create path outside this
#      do-not-edit lib.
#
#      Create shape = a file test naming a target parameter: a create branch has
#      to ask whether the target is there before creating it, and the positive
#      control drives that the lib asks no such question of its target today.
#      The operator class is the bash file tests (uppercase ones included, so a
#      `-L`/`-S` probe is not a way past it) and the variable half accepts any
#      target-bearing name the lib uses — `diff_target` as much as `real_target` —
#      after an optional path prefix. A string test like `-z` is deliberately
#      outside the class:
#      it asks whether the parameter is EMPTY, not whether the file is there.
#      The two assert names are matched anywhere in the text, comments included
#      — the lib is expected to stay free of the names, not to explain them.
#
#      POLARITY: each negative asserts its OWN diagnostic, exactly, so a probe
#      widened until everything trips it reddens the other two. All three share
#      this file with the positive control, so a scanner that reports
#      unconditionally reddens the control instead of reading as passing
#      negatives.
# ---------------------------------------------------------------------------
MIGRATION_EDITABLE='guard-migration: assert_diff_in_editable_region referenced'
MIGRATION_REMOVAL='guard-migration: assert_removal_evidence referenced'
MIGRATION_CREATE='guard-migration: target file test — create-shaped branch'

# find_guard_migration — echo one diagnostic per guard/create shape found in a
# candidate lib text; silence means none of the three is present. Arg: $1 file.
find_guard_migration() {
  local candidate="$1"
  if grep -qF -e 'assert_diff_in_editable_region' "${candidate}"; then
    printf '%s\n' "${MIGRATION_EDITABLE}"
  fi
  if grep -qF -e 'assert_removal_evidence' "${candidate}"; then
    printf '%s\n' "${MIGRATION_REMOVAL}"
  fi
  if grep -qE -e '-[abcdefghkprstuwxGLNOS][[:space:]]+[^[:space:]]*\$\{?[A-Za-z_]*[Tt]arget' "${candidate}"; then
    printf '%s\n' "${MIGRATION_CREATE}"
  fi
}

# build_mutated_lib — copy the live lib, append one mutation, and prove the copy
# both parses and carries the injection, so a mutation that silently failed to
# land cannot read as a passing negative. Args: $1 destination, $2 injected
# shell text, $3 fixed string the injection must contain.
build_mutated_lib() {
  local dest="$1" injection="$2" needle="$3"
  {
    cat "${LIB}"
    printf '%s\n' "${injection}"
  } >"${dest}"
  bash -n "${dest}" || {
    echo "the mutation produced unparseable shell, so the probe proves nothing" >&2
    return 1
  }
  grep -qF -e "${needle}" "${dest}" || {
    echo "the mutation did not land in ${dest}, so this probe would assert nothing" >&2
    return 1
  }
}

@test "static: git-txn.sh invokes neither pre-apply assert and carries no create branch" {
  run find_guard_migration "${LIB}"
  [ "${status}" -eq 0 ]
  [[ -z "${output}" ]] || {
    echo "the live transaction lib tripped the migration probe: ${output}" >&2
    return 1
  }
}

@test "an editable-region assert introduced into git-txn.sh trips the probe" {
  local mutated="${WORK}/with-editable-assert.sh"
  build_mutated_lib "${mutated}" \
    '_git_txn_migrated() { assert_diff_in_editable_region "$1" "$2"; }' \
    'assert_diff_in_editable_region'

  run find_guard_migration "${mutated}"
  [[ "${output}" == "${MIGRATION_EDITABLE}" ]] || {
    echo "expected exactly the editable-region diagnostic, got: ${output}" >&2
    return 1
  }
}

@test "a removal-evidence assert introduced into git-txn.sh trips the probe" {
  local mutated="${WORK}/with-removal-assert.sh"
  build_mutated_lib "${mutated}" \
    '_git_txn_migrated() { assert_removal_evidence "$1" "$2" "$3" "$4"; }' \
    'assert_removal_evidence'

  run find_guard_migration "${mutated}"
  [[ "${output}" == "${MIGRATION_REMOVAL}" ]] || {
    echo "expected exactly the removal-evidence diagnostic, got: ${output}" >&2
    return 1
  }
}

@test "a create-shaped branch introduced into git-txn.sh trips the probe" {
  local mutated="${WORK}/with-create-branch.sh"
  build_mutated_lib "${mutated}" \
    '_git_txn_migrated() {
  local real_target="$1"
  if [[ ! -e "${real_target}" ]]; then
    : >"${real_target}"
  fi
}' \
    'if [[ ! -e "${real_target}" ]]; then'

  run find_guard_migration "${mutated}"
  [[ "${output}" == "${MIGRATION_CREATE}" ]] || {
    echo "expected exactly the create-branch diagnostic, got: ${output}" >&2
    return 1
  }
}

# The shape a narrower probe let through: `diff_target` is a real git_txn_apply
# parameter, and the test reaches it through a path composed under install_root.
# A probe anchored on the variable's first characters, or one requiring the `$` to
# follow the operator's whitespace directly, passes this mutation — which reads as
# coverage while the create branch it is meant to catch is sitting in the lib.
@test "a create branch on a composed diff_target path trips the probe" {
  local mutated="${WORK}/with-composed-create-branch.sh"
  build_mutated_lib "${mutated}" \
    '_git_txn_migrated() {
  local install_root="$1" diff_target="$2"
  if [[ ! -f "${install_root}/${diff_target}" ]]; then
    : >"${install_root}/${diff_target}"
  fi
}' \
    'if [[ ! -f "${install_root}/${diff_target}" ]]; then'

  run find_guard_migration "${mutated}"
  [[ "${output}" == "${MIGRATION_CREATE}" ]] || {
    echo "expected exactly the create-branch diagnostic, got: ${output}" >&2
    return 1
  }
}
