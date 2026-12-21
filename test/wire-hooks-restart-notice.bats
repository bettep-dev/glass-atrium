#!/usr/bin/env bats
# wire-hooks-restart-notice.bats — pins the hook-rewire restart notice, its marker, and the
# doctor lifecycle that retires the marker.
#
# Claude Code snapshots settings.json hook bindings at SESSION START, so a binding this install
# adds, drops, or retires is inert in every already-running session. Nothing told the user that,
# and nothing recorded that a restart was owed. wire_hooks now announces it and writes a marker;
# doctor reports the marker until its window expires.
#
# WHAT THIS SUITE DOES NOT CLAIM: that a restart HAPPENED. Activation is not observable — the
# binding snapshot is taken inside a process this tree cannot see. So a fired-log artifact newer
# than the marker proves only that SOME hook fired (possibly the OLD binding, inside a session
# that started before the rewire), never that the new binding is live. The newer-artifact row pins that refutation as
# a regression test: the marker survives an observation and clears ONLY by window expiry.
#
# The notice condition is `added > 0 OR removed > 0`, not `added > 0`: a changed matcher takes the
# remove+add path, so a matcher-only change wires nothing new yet still needs the same restart.
# The stale-matcher row is that row.
#
# BATS GATING NOTE (measured on bash 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15 — bash is the variable, not
# bats): @test bodies run under errexit, but a bare non-final `[[ ]]` / `(( ))` does NOT gate on macOS
# bash 3.2.57 and DOES gate from bash 4.4 onward, CI's bash 5.3.9 included — whereas `[ ]`, `let`, a
# plain command and any final command gate on EVERY version.
# The exemption is a bash-VERSION property of the `[[` reserved-word construct, not a bats behaviour and
# not a consequence of the keyword being read as a tested condition — 4.4+ reads it the same way and
# still gates. Every assertion here `return 1`s on mismatch, so each one independently fails everywhere.
#
# Nothing outside the sandbox is written: GA_TARGET_HOME redirects settings.json and GA_DATA_ROOT
# redirects the marker + artifact roots, so neither ~/.claude nor ~/.glass-atrium is touched.
# The unredirected-root row is the one case that leaves GA_DATA_ROOT UNSET — that is its subject — and redirects HOME
# into the sandbox instead, so the HOME-anchored fallback still cannot reach the live install.
#
# Run via: bats test/wire-hooks-restart-notice.bats
# Requires: bats >= 1.5.0, jq, bash 3.2+

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"

setup() {
  load 'lib/bats-db-seal'
  ga_bats_db_seal
  command -v jq >/dev/null 2>&1 || skip "jq required"
  [[ -f "${GA}/lib/ga-core.sh" ]] || skip "ga-core.sh not found: ${GA}/lib/ga-core.sh"

  SANDBOX="$(mktemp -d -t ga-rewire-notice-bats.XXXXXX)"
  TARGET="${SANDBOX}/target"
  DATA="${SANDBOX}/dataroot"
  GA_SANDBOX="${SANDBOX}/ga"
  FAKE_HOME="${SANDBOX}/home"
  MANIFEST="${SANDBOX}/manifest.json"
  SETTINGS="${TARGET}/settings.json"
  MARKER="${DATA}/data/hook-rewire-pending"
  # Where an unguarded note_hook_rewire would land with GA_DATA_ROOT unset — the leak path the unredirected-root row refutes.
  LEAK_MARKER="${FAKE_HOME}/.glass-atrium/data/hook-rewire-pending"
  mkdir -p "${TARGET}" "${DATA}/data" "${DATA}/logs" "${GA_SANDBOX}/agents" "${FAKE_HOME}"
  printf '{"version":"1.0.1","files":[],"hashes":{}}\n' >"${MANIFEST}"
  printf '{"version":"1.0.0","agents":{}}\n' >"${GA_SANDBOX}/agent-registry.json"
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

NOTICE="RESTART REQUIRED"

# Drive the REAL wire_hooks against the sandbox under the strict mode the entry point arms.
run_wire() {
  run env GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    wire_hooks
  ' _ "${GA}"
}

# Drive the REAL retire_hook_binding for one basename.
run_retire() {
  run env GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    retire_hook_binding "$2"
  ' _ "${GA}" "$1"
}

# Drive the REAL note_hook_rewire in the UNREDIRECTED shape the leaking suites have: GA_DATA_ROOT
# unset, so it falls back to ${HOME}/.glass-atrium. HOME points into the sandbox, so that fallback
# can never resolve to the operator's live install whatever the guard does.
run_rewire_unredirected() {
  run env -u GA_DATA_ROOT HOME="${FAKE_HOME}" GA_TARGET_HOME="${TARGET}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    note_hook_rewire 1 0 0
  ' _ "${GA}"
}

# Run the REAL run_doctor against the sandbox. GA_SKIP_DB_SETUP takes the documented opt-out branch
# so no database is ever contacted, and the monitor port is the discard port.
run_doctor_sandbox() {
  run env GA_LIB_DIR="${GA}/scripts/lib" GA_TARGET_HOME="${TARGET}" GA_MANIFEST="${MANIFEST}" \
    GA_GENERATE_MANIFEST="${SANDBOX}/no-such-manifest-gen" GA_DATA_ROOT="${DATA}" \
    ATRIUM_UPDATE_STATE_DIR="${SANDBOX}/state" ATRIUM_MONITOR_PORT="9" \
    GA_SKIP_DB_SETUP=1 \
    bash -c '
      set -Eeuo pipefail
      source "$1/lib/ga-core.sh"
      source "$1/test/lib/remote-run-stub.bash"
      ga_init_env "$2"
      run_doctor
    ' _ "${GA}" "${GA_SANDBOX}"
}

assert_has() {
  [[ "${output}" == *"${1}"* ]] || {
    echo "output missing '${1}':" >&2
    echo "${output}" >&2
    return 1
  }
}

refute_has() {
  [[ "${output}" != *"${1}"* ]] || {
    echo "output unexpectedly holds '${1}':" >&2
    echo "${output}" >&2
    return 1
  }
}

# Append a hook-group carrying an EXPECTED (event, basename) pair under an UNEXPECTED matcher —
# exactly the residue a matcher change leaves behind. Read off the live file so no hook filename is
# hardcoded here.
add_stale_matcher_row() {
  local tmp="${SANDBOX}/stale.json"
  jq '
    (.hooks | to_entries[0]) as $e
    | ($e.value[0].hooks[0].command) as $cmd
    | .hooks[$e.key] += [ { "matcher": "GA-STALE-PROBE", "hooks": [ { "type": "command", "command": $cmd } ] } ]
  ' "${SETTINGS}" >"${tmp}" || return 1
  mv -f -- "${tmp}" "${SETTINGS}"
}

# Basename of the first wired Atrium command — the retire target, again never hardcoded.
first_wired_basename() {
  jq -r '(.hooks | to_entries[0].value[0].hooks[0].command) | split("/") | last' "${SETTINGS}"
}

# $1 = epoch the marker claims it was written at.
write_marker() {
  printf 'epoch=%s\nadded=1 removed=0 retired=0\n' "$1" >"${MARKER}"
}

# $1 = path, $2 = epoch. `touch -t` reads LOCAL time on both flavors, so the stamp is rendered
# local on both too (a -u stamp fed to a local -t would shift the file by the UTC offset).
set_mtime() {
  local stamp
  stamp="$(date -r "$2" +%Y%m%d%H%M.%S 2>/dev/null)" || stamp="$(date -d "@$2" +%Y%m%d%H%M.%S)"
  touch -t "${stamp}" -- "$1"
}

# Warning count off the doctor PASS breakdown; empty when the run did not reach a PASS line.
summary_warns() {
  printf '%s\n' "${output}" | sed -n 's/.*doctor: PASS (with \([0-9][0-9]*\) warning.*/\1/p' | head -n 1
}

@test "a run that adds bindings announces the restart and writes the marker" {
  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  assert_has "${NOTICE}" || return 1
  [[ -f "${MARKER}" ]] || return 1
  grep -q '^epoch=[0-9][0-9]*$' "${MARKER}" || return 1
  grep -q 'added=[1-9]' "${MARKER}" || return 1
}

@test "a zero-mutation re-run announces nothing and writes no marker" {
  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi

  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  assert_has "0 binding(s) added" || return 1
  refute_has "${NOTICE}" || return 1
  [[ ! -e "${MARKER}" ]] || return 1
}

@test "added=0 with a stale matcher dropped still announces and marks" {
  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  add_stale_matcher_row || return 1

  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  assert_has "0 binding(s) added" || return 1
  assert_has "1 stale hook command(s) dropped" || return 1
  assert_has "${NOTICE}" || return 1
  [[ -f "${MARKER}" ]] || return 1
  grep -q 'removed=1' "${MARKER}" || return 1
}

# run_wire with the binding-options table replaced by $1 (rows, one per line).
run_wire_with_options() {
  run env GA_TARGET_HOME="${TARGET}" GA_DATA_ROOT="${DATA}" bash -c '
    set -Eeuo pipefail
    source "$1/lib/ga-core.sh"
    ga_init_env "$1"
    option_rows="$2"
    get_expected_binding_option_rows() { printf "%s\n" "${option_rows}"; }
    wire_hooks
  ' _ "${GA}" "$1"
}

@test "a run whose only change is a binding-options repair still announces and marks" {
  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi

  run_wire_with_options $'Stop\tcost-tracker.sh\t{"asyncRewake":true,"timeout":1200}'

  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
  assert_has "0 binding(s) added" || return 1
  assert_has "${NOTICE}" || return 1
  grep -q 'repaired=2' "${MARKER}" || {
    cat "${MARKER}"
    return 1
  }
}

@test "retire_hook_binding announces and marks at its own summary" {
  run_wire
  [[ "${status}" -eq 0 ]] || return 1
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  local hook
  hook="$(first_wired_basename)"
  [[ -n "${hook}" ]] || return 1

  run_retire "${hook}"
  [[ "${status}" -eq 0 ]] || return 1
  assert_has "${NOTICE}" || return 1
  [[ -f "${MARKER}" ]] || return 1
  grep -q 'retired=[1-9]' "${MARKER}" || return 1
}

# Make-it-red recipe for the older-artifact row: INVERT the activity comparison in _doctor_report_rewire_marker
# (`-gt` -> `-le`), which reddens the older-artifact and newer-artifact rows together because they are the two sides of that one
# comparison. Reverting the artifact glob to a fixed filename reddens the newer-artifact row ALONE — an unseen
# artifact is exactly what the older-artifact row already expects, so that recipe never falsifies this test.
@test "an artifact OLDER than the marker reports no activity and keeps the marker" {
  local now
  now="$(date +%s)"
  write_marker "${now}"
  : >"${DATA}/data/zz-arbitrary-probe-fired.log"
  set_mtime "${DATA}/data/zz-arbitrary-probe-fired.log" "$((now - 60))"

  run_doctor_sandbox
  assert_has "NO hook activity observed since the rewire" || return 1
  [[ -f "${MARKER}" ]] || return 1
}

@test "an artifact NEWER than the marker reports activity yet the marker is RETAINED" {
  local now
  now="$(date +%s)"
  write_marker "${now}"
  : >"${DATA}/data/zz-arbitrary-probe-fired.log"
  set_mtime "${DATA}/data/zz-arbitrary-probe-fired.log" "$((now + 60))"

  run_doctor_sandbox
  assert_has "hook activity observed since the rewire" || return 1
  refute_has "NO hook activity observed since the rewire" || return 1
  assert_has "does NOT prove the new binding is live" || return 1
  # The refuted premise, pinned: an observation never resolves the marker.
  [[ -f "${MARKER}" ]] || return 1
}

@test "a marker past the window is cleaned up with no report row" {
  local now
  now="$(date +%s)"
  write_marker "$((now - 8 * 86400))"

  run_doctor_sandbox
  refute_has "hook activity observed since the rewire" || return 1
  refute_has "hook rewire pending" || return 1
  [[ ! -e "${MARKER}" ]] || return 1
}

@test "the marker changes neither the warning count nor the exit code" {
  run_doctor_sandbox
  local base_status="${status}" base_warns
  base_warns="$(summary_warns)"

  # No artifact seeding: neither report branch touches a counter, and the asserted substring is
  # common to both wordings — the branch the count-and-exit row does not distinguish is fixture it does not need.
  local now
  now="$(date +%s)"
  write_marker "${now}"

  run_doctor_sandbox
  assert_has "hook activity observed since the rewire" || return 1
  [[ "${status}" -eq "${base_status}" ]] || return 1
  [[ "$(summary_warns)" == "${base_warns}" ]] || return 1
}

# Make-it-red recipe for the unredirected-root row: drop the TEST-HARNESS SANDBOX GUARD block from note_hook_rewire — the
# marker then lands under ${HOME}/.glass-atrium/data, which for every suite inheriting the operator's
# $HOME is the LIVE data root doctor reads.
@test "an unredirected GA_DATA_ROOT under bats sends the marker to the bats sandbox" {
  run_rewire_unredirected
  [[ "${status}" -eq 0 ]] || return 1
  local redirected="${BATS_TEST_TMPDIR}/ga-rewire-marker/hook-rewire-pending"
  [[ -f "${redirected}" ]] || return 1
  grep -q 'added=1' "${redirected}" || return 1
  [[ ! -e "${LEAK_MARKER}" ]] || return 1
}
