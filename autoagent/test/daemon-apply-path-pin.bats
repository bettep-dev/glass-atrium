#!/usr/bin/env bats
# daemon-apply-path-pin.bats — apply_diff lands bytes ONLY on the row's own target.
#
# WHY: the transaction (lib/git-txn.sh) reads "which file does this diff touch"
# from header lines it selects by its own rules — an adjacent '--- ' -> '+++ '
# pair for the count, the FIRST '+++ ' line for the basename. git reads the
# headers by its rules. A lone '+++ b/<target>' line ahead of a real pair naming a
# sibling satisfies both of those guards, so only git's own reading says which
# file a diff writes. The before-image and verify_patched are bound to the row's
# target: bytes on a sibling would be outside both.
#
# PINNED HERE (apply_diff in isolation — the layer that asks git itself):
#   * `git apply --numstat --summary` must print exactly one line naming the
#     target; a sibling path, a second file, or a rename / mode-change summary
#     line is refused with rc 1 (the caller's patch_apply_failed path) and NO
#     bytes are written to either file;
#   * the real apply carries --include for the target;
#   * an ordinary single-file diff still applies (rc 0, APPLY_STRATEGY=recount);
#   * a located diff that no longer applies still returns rc 3 (needs_regen).
#
# The orphan-header guard in lib/git-txn.sh is pinned in git-txn-gitfree.bats,
# the pre-apply landing-zone verdict (foreign_target) in
# daemon-apply-landing-zone.bats.
#
# EXTRACTION NOTE: daemon-apply.sh runs top-level code and is NOT sourceable, so
# apply_diff is extracted (header → first column-0 close brace) and sourced with
# stand-ins for the globals and helpers it reads.
#
# Run via: bats autoagent/test/daemon-apply-path-pin.bats

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
DAEMON_APPLY="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  [[ -f "${DAEMON_APPLY}" ]] || skip "daemon-apply.sh not found: ${DAEMON_APPLY}"
  command -v git >/dev/null 2>&1 || skip "git not on PATH"
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-path-pin.XXXXXX)"

  SNIPPET="${WORK}/apply_diff.sh"
  # apply_diff calls the shape gate first, so both functions are lifted.
  awk '/^diff_shape_violation\(\)[[:space:]]*\{/{f=1} f{print} f&&/^\}/{exit}' \
    "${DAEMON_APPLY}" >"${SNIPPET}"
  awk '/^apply_diff\(\)[[:space:]]*\{/{f=1} f{print} f&&/^\}/{exit}' \
    "${DAEMON_APPLY}" >>"${SNIPPET}"
  grep -q '^apply_diff()' "${SNIPPET}" || {
    echo "could not extract apply_diff from daemon-apply.sh" >&2
    return 1
  }
  [[ -s "${SNIPPET}" ]] || {
    echo "could not extract apply_diff from daemon-apply.sh" >&2
    return 1
  }

  # The agents tree: the row's target and a sibling the diff must never reach.
  mkdir -p -- "${WORK}/agents"
  TARGET="${WORK}/agents/probe.md"
  SIBLING="${WORK}/agents/victim.md"
  printf '%s\n' '# Probe Agent' 'keep' 'tail' >"${TARGET}"
  printf '%s\n' '# Victim Agent' 'keep' 'tail' >"${SIBLING}"
  cp -p -- "${TARGET}" "${WORK}/probe.pristine"
  cp -p -- "${SIBLING}" "${WORK}/victim.pristine"

  # Driver: the module globals + helpers apply_diff reads, then the function.
  DRIVER="${WORK}/driver.sh"
  cat >"${DRIVER}" <<EOF
set -uo pipefail
GIT_ROOT='${WORK}'
GIT_PATHSPEC='agents/'
_APPLY_DIR_ARGS=("--directory=agents")
PKG_PYTHON=python3
DIFF_SHAPE_PY='${DAEMON_APPLY%/*}/daemon_cycle_parts/diff_shape.py'
APPLY_STRATEGY=""
delete_scratch_files() { command rm -f -- "\$@"; } # GA-RM[unvalidatable]: a stub of the script's own guarded helper; its operands are an argument list, never one variable
emit_log() { printf 'LOG %s\n' "\$1" >&2; }
ts_now_json() { printf '"t"'; }
json_escape() { printf '"%s"' "\$(cat)"; }
source '${SNIPPET}'
rc=0
apply_diff '${TARGET}' "\$(cat "\$1")" 'lbl' '${TARGET}' || rc=\$?
printf 'STRATEGY=%s\n' "\${APPLY_STRATEGY}"
exit "\${rc}"
EOF
}

teardown() {
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

_write_diff() {
  printf '%s\n' "$@" >"${WORK}/proposal.diff"
}

# The shape gate reads the diff as written and answers first when git can parse it;
# the path pin reads it the way the real apply does (--recount) and answers the rest.
_refused_as_foreign() {
  [[ "${stderr}" == *"diff_shape_reject"* || "${stderr}" == *"foreign_target"* ]]
}

_both_pristine() {
  cmp -s "${WORK}/probe.pristine" "${TARGET}" && cmp -s "${WORK}/victim.pristine" "${SIBLING}"
}

@test "a decoy '+++' line naming the target ahead of a pair naming a sibling is refused (foreign_target); neither file changes" {
  _write_diff \
    '+++ b/probe.md' \
    '--- a/victim.md' '+++ b/victim.md' '@@ -1,3 +1,4 @@' ' # Victim Agent' ' keep' '+injected' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 1 ]
  _refused_as_foreign
  [[ "${stderr}" == *"victim.md"* ]] || return 1
  _both_pristine
}

# A hunk header with wrong counts is a parse failure for a plain read; the real apply recounts
# and would land the bytes on the sibling. Both the shape gate and the path pin read the diff
# with the apply's own --recount, so either refuses it.
@test "the same decoy with hunk counts only --recount can repair is still refused; neither file changes" {
  _write_diff \
    '+++ b/probe.md' \
    '--- a/victim.md' '+++ b/victim.md' '@@ -1,9 +1,9 @@' ' # Victim Agent' ' keep' '+injected' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 1 ]
  _refused_as_foreign
  [[ "${stderr}" == *"victim.md"* ]] || return 1
  _both_pristine
}

@test "a diff git reads as two files is refused (foreign_target); neither file changes" {
  _write_diff \
    'diff --git a/probe.md b/probe.md' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+one' ' tail' \
    'diff --git a/victim.md b/victim.md' \
    '--- a/victim.md' '+++ b/victim.md' '@@ -1,3 +1,4 @@' ' # Victim Agent' ' keep' '+two' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 1 ]
  _refused_as_foreign
  _both_pristine
}

@test "a mode change riding on the target's own diff is refused (foreign_target); the target keeps its bytes and mode" {
  local mode_before
  mode_before="$(ls -l "${TARGET}" | cut -c1-10)"
  _write_diff \
    'diff --git a/probe.md b/probe.md' 'old mode 100644' 'new mode 100755' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+one' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 1 ]
  _refused_as_foreign
  _both_pristine
  [ "$(ls -l "${TARGET}" | cut -c1-10)" = "${mode_before}" ]
}

@test "an ordinary single-file diff still applies (rc 0, recount) and the sibling is untouched" {
  _write_diff \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+a new body line' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 0 ]
  [[ "${output}" == *"STRATEGY=recount"* ]] || return 1
  [ "$(cat "${TARGET}")" = "$(printf '%s\n' '# Probe Agent' 'keep' 'a new body line' 'tail')" ]
  cmp -s "${WORK}/victim.pristine" "${SIBLING}"
}

@test "a located diff that no longer applies still returns rc 3 (needs_regen), not the foreign_target refusal" {
  _write_diff \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' a line long gone' '+a new body line' ' tail'

  run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 3 ]
  [[ "${stderr}" == *"located_diff_rejected"* ]] || return 1
  [[ "${stderr}" != *"foreign_target"* ]] || return 1
  _both_pristine
}

# pin_gate STATUS [REASON] — a stand-in gate file whose shape form passes every diff and whose pin
# form prints REASON and ends with STATUS; prints the path of a driver that uses it.
pin_gate() {
  printf '%s\n' 'import sys' \
    "if sys.argv[1] == 'pin':" \
    "    sys.stdout.write('${2:-}')" \
    "    raise SystemExit($1)" >"${WORK}/gate.py"
  sed "s|^DIFF_SHAPE_PY=.*|DIFF_SHAPE_PY='${WORK}/gate.py'|" "${DRIVER}" >"${WORK}/driver-pin-gate.sh"
  grep -q "^DIFF_SHAPE_PY='${WORK}/gate.py'$" "${WORK}/driver-pin-gate.sh"
  printf '%s\n' "${WORK}/driver-pin-gate.sh"
}

@test "a path pin that does not answer refuses an ordinary diff; neither file changes" {
  local driver exit_status
  _write_diff \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+a new body line' ' tail'
  # 3: the pin ended some other way. 1: it reports a violation and gives no reason.
  for exit_status in 3 1; do
    driver="$(pin_gate "${exit_status}")"

    run --separate-stderr bash "${driver}" "${WORK}/proposal.diff"

    [ "${status}" -eq 1 ]
    [[ "${stderr}" == *"foreign_target"*"the path pin did not run (exit ${exit_status})"*"NOT applied"* ]] || {
      printf 'exit %s: %s\n' "${exit_status}" "${stderr}" >&2
      return 1
    }
    _both_pristine
  done
}

@test "an ordinary diff the pin refuses is refused under the pin's own reason; neither file changes" {
  _write_diff \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+a new body line' ' tail'

  run --separate-stderr bash "$(pin_gate 1 'made-up reason')" "${WORK}/proposal.diff"

  [ "${status}" -eq 1 ]
  [[ "${stderr}" == *"foreign_target"*"made-up reason; NOT applied"* ]] || {
    printf '%s\n' "${stderr}" >&2
    return 1
  }
  _both_pristine
}

@test "a two-file diff the pin passes is applied to the row's own path alone: the script reads no target of its own" {
  _write_diff \
    'diff --git a/probe.md b/probe.md' \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+one' ' tail' \
    'diff --git a/victim.md b/victim.md' \
    '--- a/victim.md' '+++ b/victim.md' '@@ -1,3 +1,4 @@' ' # Victim Agent' ' keep' '+two' ' tail'

  run --separate-stderr bash "$(pin_gate 0)" "${WORK}/proposal.diff"

  [ "${status}" -eq 0 ] || {
    printf '%s\n' "${stderr}" >&2
    return 1
  }
  [ "$(cat "${TARGET}")" = "$(printf '%s\n' '# Probe Agent' 'keep' 'one' 'tail')" ]
  cmp -s "${WORK}/victim.pristine" "${SIBLING}"
}

# record_git_calls — puts a git in front of PATH that writes each call's arguments to one line of
# ${WORK}/git-calls.log (each argument ended by U+001F) and then runs the real git.
record_git_calls() {
  local real_git
  real_git="$(command -v git)"
  mkdir -p -- "${WORK}/bin"
  printf '%s\n' '#!/usr/bin/env bash' \
    "{ printf '%s\\x1f' \"\$@\"; printf '\\n'; } >>'${WORK}/git-calls.log'" \
    "exec '${real_git}' \"\$@\"" >"${WORK}/bin/git"
  chmod +x "${WORK}/bin/git"
}

@test "the read of what the diff touches and the real apply are the calls git receives, and the apply names the row's own path" {
  local sep=$'\x1f' reads applies
  record_git_calls
  _write_diff \
    '--- a/probe.md' '+++ b/probe.md' '@@ -1,3 +1,4 @@' ' # Probe Agent' ' keep' '+a new body line' ' tail'

  PATH="${WORK}/bin:${PATH}" run --separate-stderr bash "${DRIVER}" "${WORK}/proposal.diff"

  [ "${status}" -eq 0 ]
  [ "$(cat "${TARGET}")" = "$(printf '%s\n' '# Probe Agent' 'keep' 'a new body line' 'tail')" ]
  # one call reads the patch the way the apply will, and changes nothing
  reads="$(grep -c -- "${sep}apply${sep}--recount${sep}--numstat${sep}--summary${sep}" "${WORK}/git-calls.log")"
  [ "${reads}" -eq 1 ]
  # the one other apply call is the one that writes, and it carries --include for the row's path
  applies="$(grep -- "${sep}apply${sep}" "${WORK}/git-calls.log" | grep -vc -- "${sep}--numstat${sep}")"
  [ "${applies}" -eq 1 ]
  grep -- "${sep}apply${sep}" "${WORK}/git-calls.log" | grep -v -- "${sep}--numstat${sep}" \
    | grep -q -- "${sep}--include=agents/probe.md${sep}"
}
