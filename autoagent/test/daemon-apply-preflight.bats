#!/usr/bin/env bats
# daemon-apply test-suite PREFLIGHT suite (T1a root presence + T22 green-suite
# gate). Pins that the daemon loud-fails (exit 16) BEFORE the lock rather than
# mutating a harness it cannot verify: the four test roots must be present, and
# on the batch/cron path the suite prerequisites must be installed and the suite
# must exit 0. Escape hatches (AUTOAGENT_ALLOW_UNVERIFIED / --dry-run / the
# AUTOAGENT_PREFLIGHT_ACTIVE re-entry sentinel) are pinned too, as is the split on
# the single-proposal path: the unattended graduation (machine actor) runs the
# green suite, the operator approve (monitor-user) is exempt. Plus the ONE flaky retry (a first suite
# failure re-runs the FULL suite once behind a loud green_gate_flaky_retry WARN;
# a second failure hits the unchanged preflight_fatal). A runner that REFUSES on an
# unusable toolchain is classified apart from that red suite by the exit code the
# runner reserves for it, since the rc is the only channel between the two scripts.
# Every code-behavior row FAILS at HEAD (no preflight exists there) and passes after.
#
# Assertion idiom: `[[ ... ]] || return 1`. @test bodies run under errexit, but a
# bare non-final `[[ ]]` / `(( ))` failure does not abort on macOS bash 3.2.57 —
# it DOES on Linux bash 5.3.9 in CI (measured, bats 1.13.0 both legs, so bash is
# the variable, not bats) — whereas a plain command's non-zero return is caught on
# both. Routing every assertion through `|| return 1` makes each one actually gate
# the test on both platforms (and reports the failing line). Single-bracket `[ ]`
# is caught bare everywhere, but `[[ ]]` is needed for the `== *glob*` output
# checks, so the idiom is applied uniformly.
#
# Hermetic: a mktemp "real tree" holds a COPIED daemon + its sourced libs, so
# GA_ROOT (= the realpathed script dir's parent) is the sandbox and the four
# roots are present/absent under test control — nothing under the live tree is
# read or written. A fake HOME keeps the daemon's HOME-anchored reports dir,
# agents dir and backfill script inside the sandbox. psql is masked so the
# deterministic report-fallback path runs with no DB. The green-suite runner is stubbed (AUTOAGENT_BATS_RUNNER) so the
# real suite is never shelled recursively.
#
# Run via: bats autoagent/test/daemon-apply-preflight.bats
# Requires: bats >= 1.5.0, bash 3.2+, git, python3

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
REAL_SCRIPT="${GA}/autoagent/daemon-apply.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${GA}/scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=approve-token.bash
source "${GA}/autoagent/test/approve-token.bash"

# mirror_path — symlink every real-PATH executable into $1 EXCEPT the names in
# $2.. (whole-PATH mirror per build_psql_masked_stub precedent: an allowlist that
# misses one coreutil makes the daemon exit 127 opaquely). Masking psql forces
# the report fallback; masking bats/parallel simulates a missing prerequisite.
mirror_path() {
  local dest="$1"
  shift
  # psql and claude are excluded UNCONDITIONALLY, not per call site: a `cat >` onto a mirrored
  # symlink follows it and truncates the REAL binary at the far end, and a call site that forgets
  # the argument is all it takes. (Precedent: daemon-apply-zero-eligible-row.bats, which also
  # excludes git — this suite cannot, because the daemon's tool-presence loop hard-requires git and
  # this suite carries no git shim to satisfy it. Any stub aimed at a mirror must add its name here
  # AND `rm -f` the target first.) claude is safe to drop: the fixtures never reach a model call,
  # which is why this suite already passes on a claude-less CI runner.
  local excl=" $* psql claude "
  mkdir -p -- "${dest}"
  local d f name
  local old_ifs="${IFS}"
  IFS=:
  for d in ${PATH}; do
    [[ -d "${d}" ]] || continue
    for f in "${d}"/*; do
      [[ -x "${f}" && ! -d "${f}" ]] || continue
      name="${f##*/}"
      case "${excl}" in
        *" ${name} "*) continue ;;
      esac
      [[ -e "${dest}/${name}" ]] || ln -sf "${f}" "${dest}/${name}"
    done
  done
  IFS="${old_ifs}"
}

# setup_file — build the shared mirror PATHs ONCE (read-only across tests):
# PSQL_MASKED keeps bats/parallel (prereqs present, report fallback); NOPREREQ
# additionally drops bats + parallel (prereq-absent simulation).
setup_file() {
  PSQL_MASKED="${BATS_FILE_TMPDIR}/bin-psqlmasked"
  NOPREREQ="${BATS_FILE_TMPDIR}/bin-noprereq"
  if [[ -f "${REAL_SCRIPT}" ]]; then
    mirror_path "${PSQL_MASKED}" psql
    mirror_path "${NOPREREQ}" psql bats parallel
  fi
  export PSQL_MASKED NOPREREQ
}

setup() {
  [[ -f "${REAL_SCRIPT}" ]] || skip "daemon-apply.sh not found: ${REAL_SCRIPT}"
  # pwd -P resolves /var -> /private/var so realpath-derived GA_ROOT stays canonical.
  WORK="$(ga_mktemp_dir_resolved -t daemon-apply-preflight-bats.XXXXXX)"
  AGENTS="${WORK}/agents"
  REPORTS="${WORK}/reports"
  FAKE_HOME="${WORK}/home"
  MARKER="${WORK}/runner.fired"
  RUNNER_LOG="${WORK}/runner.calls"
  mkdir -p -- "${AGENTS}" "${REPORTS}" "${FAKE_HOME}"
  printf '%s\n' '{"patches": []}' >"${WORK}/report.json"
}

teardown() {
  # `--` goes before the mode: BSD chmod reads one after the mode as a file name.
  [[ -n "${WORK:-}" && -d "${WORK}" ]] && chmod -R -- u+rwX "${WORK}" 2>/dev/null || true
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# make_sandbox — copy the daemon + its load-time libs into ${WORK}/real so the
# copied script's GA_ROOT is the sandbox. $1="roots" creates all four test roots;
# "noroots" omits them. Sets REAL + SANDBOX_SCRIPT.
make_sandbox() {
  local want_roots="$1"
  REAL="${WORK}/real"
  mkdir -p -- "${REAL}/autoagent/lib" "${REAL}/scripts/lib"
  cp -p -- "${REAL_SCRIPT}" "${REAL}/autoagent/daemon-apply.sh"
  cp -p -- "${GA}/autoagent/lib/git-txn.sh" "${REAL}/autoagent/lib/git-txn.sh"
  cp -p -- "${GA}/autoagent/daemon_cycle.py" "${REAL}/autoagent/daemon_cycle.py"
  cp -Rp -- "${GA}/autoagent/daemon_cycle_parts" "${REAL}/autoagent/daemon_cycle_parts"
  cp -p -- "${GA}/scripts/lib/apply-lock.sh" "${REAL}/scripts/lib/apply-lock.sh"
  cp -p -- "${GA}/scripts/lib/path-guard.sh" "${REAL}/scripts/lib/path-guard.sh"
  cp -p -- "${GA}/scripts/lib/ga-python.sh" "${REAL}/scripts/lib/ga-python.sh"
  SANDBOX_SCRIPT="${REAL}/autoagent/daemon-apply.sh"
  if [[ "${want_roots}" == "roots" ]]; then
    mkdir -p -- "${REAL}/test" "${REAL}/hooks/test" \
      "${REAL}/scripts/test" "${REAL}/autoagent/test"
  fi
}

# make_runner — write an executable green-suite runner STUB that records it fired
# (touches ${MARKER}) then exits $2. Lets a test prove the gate ran (or, by the
# marker's ABSENCE, that it was skipped/exempt) without shelling the real suite.
make_runner() {
  local dest="$1" code="$2"
  # never redirect onto an inherited symlink (it truncates the far end)
  if ga_guard_path "${dest}"; then
    rm -f -- "${dest:?}"
  else
    return 1
  fi
  cat >"${dest}" <<EOF
#!/usr/bin/env bash
: >"${MARKER}"
exit ${code}
EOF
  chmod +x "${dest}"
}

# make_counting_runner — runner STUB that appends one line per invocation (with
# the sentinel value it saw) to ${RUNNER_LOG}, exiting 1 for the first $2 calls
# and 0 after. red_calls=1 simulates a transient flake (red once, green on the
# retry); a large red_calls simulates a deterministic red; 0 is always green.
make_counting_runner() {
  local dest="$1" red_calls="$2"
  # never redirect onto an inherited symlink (it truncates the far end)
  if ga_guard_path "${dest}"; then
    rm -f -- "${dest:?}"
  else
    return 1
  fi
  cat >"${dest}" <<EOF
#!/usr/bin/env bash
printf 'call sentinel=%s\n' "\${AUTOAGENT_PREFLIGHT_ACTIVE:-unset}" >>"${RUNNER_LOG}"
[[ "\$(wc -l <"${RUNNER_LOG}")" -gt ${red_calls} ]] || exit 1
exit 0
EOF
  chmod +x "${dest}"
}

# reserved_toolchain_rc / mirrored_toolchain_rc — the rc the RUNNER reserves for a
# toolchain precondition failure, and the daemon's MIRROR of it. Both are read from the
# real sources so this suite never becomes a third copy of the number; equality between
# them is what keeps the mirror from drifting, and is asserted where they are used.
reserved_toolchain_rc() {
  sed -n 's/^readonly TOOLCHAIN_PRECONDITION_RC=\([0-9]*\)$/\1/p' \
    "${GA}/scripts/run-bats-parallel.sh"
}

mirrored_toolchain_rc() {
  sed -n 's/^readonly BATS_RUNNER_TOOLCHAIN_RC=\([0-9]*\)$/\1/p' "${REAL_SCRIPT}"
}

# run_batch / run_single — invoke the sandbox daemon with a clean, controlled env
# (ambient escape-hatch vars UNSET so the suite is hermetic even when itself run
# under the green-suite). Extra env assignments are forwarded via $@.
run_batch() {
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    "$@" \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
}

run_single() {
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    "$@" \
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --agents-dir "${AGENTS}"
}

# run_single_operator — the single-proposal path as the monitor approve route drives it.
run_single_operator() {
  local token
  token="$(issue_approve_token "${FAKE_HOME}/.glass-atrium" 999)"
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    AUTOAGENT_APPROVE_TOKEN="${token}" \
    "$@" \
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --actor monitor-user --agents-dir "${AGENTS}"
}

# ---------------------------------------------------------------------------
# 1. --help stays 0 (preflight is AFTER arg-parse, so --help never reaches it)
# ---------------------------------------------------------------------------

@test "--help exits 0 (preflight runs after arg-parse)" {
  make_sandbox noroots
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" bash "${SANDBOX_SCRIPT}" --help
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" != *"test root absent"* ]] || return 1
}

@test "a copy without the interpreter resolver in its tree exits 3 and names the file" {
  make_sandbox noroots
  local resolver="${REAL}/scripts/lib/ga-python.sh"
  if ga_guard_path "${resolver}"; then rm -f -- "${resolver:?}"; fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" bash "${SANDBOX_SCRIPT}" --help
  [[ "${status}" -eq 3 ]] || {
    echo "expected exit 3, got ${status}: ${output}"
    return 1
  }
  [[ "${output}" == *"[daemon-apply] FATAL: cannot source the interpreter resolver"*"scripts/lib/ga-python.sh"* ]] || {
    echo "${output}"
    return 1
  }
}

# ---------------------------------------------------------------------------
# 2. missing root → exit 16 naming the SPECIFIC absent root (batch); no lock
# ---------------------------------------------------------------------------

@test "batch: absent test root aborts exit 16 naming the missing root" {
  make_sandbox roots
  rmdir "${REAL}/hooks/test" # leave the other three; only hooks/test is absent
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"test root absent"* ]] || return 1
  [[ "${output}" == *"hooks/test"* ]] || return 1
  # No lock was acquired (abort is before the lock dir is created).
  [[ ! -d "${REPORTS}/.apply-lock" ]] || return 1
}

# ---------------------------------------------------------------------------
# 3. root presence runs on the SINGLE-proposal path too (map, not exempt) —
#    the single path can therefore surface exit 16 (classified, not unknown)
# ---------------------------------------------------------------------------

@test "single: absent test root aborts exit 16 (root presence runs on the single path)" {
  make_sandbox noroots
  run_single PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"test root absent"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 4. AUTOAGENT_ALLOW_UNVERIFIED=1 override → proceed + log unverified
# ---------------------------------------------------------------------------

@test "override: AUTOAGENT_ALLOW_UNVERIFIED=1 proceeds past absent roots + logs UNVERIFIED" {
  make_sandbox noroots
  run env -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_ALLOW_UNVERIFIED=1 \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" == *"UNVERIFIED"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 5. --dry-run exempts the preflight — contrasted with the batch abort so the
#    row still fails at HEAD (batch→16 does not hold there)
# ---------------------------------------------------------------------------

@test "dry-run: preflight is exempt (batch aborts, dry-run does not)" {
  make_sandbox noroots
  # Batch with the same absent roots DOES abort (fails at HEAD: no preflight → 0).
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  # Dry-run over the same absent roots does NOT abort.
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    bash "${SANDBOX_SCRIPT}" --dry-run --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" != *"test root absent"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 6. re-entry sentinel → the whole gate is skipped (contrasted with batch abort)
# ---------------------------------------------------------------------------

@test "sentinel: AUTOAGENT_PREFLIGHT_ACTIVE=1 skips the gate despite absent roots" {
  make_sandbox noroots
  # Without the sentinel the same absent roots abort (fails at HEAD).
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  # With the sentinel the gate is skipped.
  run env -u AUTOAGENT_ALLOW_UNVERIFIED \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" != *"test root absent"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 7. no target file is modified when the preflight aborts (checksum before/after)
# ---------------------------------------------------------------------------

@test "abort leaves every target file byte-identical (checksum unchanged)" {
  make_sandbox noroots
  printf '%s\n' '# Probe Agent' 'protected line' >"${AGENTS}/probe.md"
  local before after
  before="$(shasum "${AGENTS}/probe.md")"
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  after="$(shasum "${AGENTS}/probe.md")"
  [[ "${before}" == "${after}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 8. missing prerequisite: bats absent → exit 16 naming the prerequisite
# ---------------------------------------------------------------------------

@test "batch: absent bats prerequisite aborts exit 16 naming bats" {
  make_sandbox roots
  run_batch PATH="${NOPREREQ}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"prerequisite absent"* ]] || return 1
  [[ "${output}" == *"bats"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 9. missing prerequisite: parallel absent (bats present) → names parallel
# ---------------------------------------------------------------------------

@test "batch: absent GNU parallel prerequisite aborts exit 16 naming parallel" {
  make_sandbox roots
  local noparallel="${WORK}/bin-noparallel"
  mirror_path "${noparallel}" psql parallel
  run_batch PATH="${noparallel}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"prerequisite absent"* ]] || return 1
  [[ "${output}" == *"parallel"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 10. red suite → exit 16 naming suite FAILURE, distinct from absence
# ---------------------------------------------------------------------------

@test "batch: a red suite aborts exit 16 (suite FAILED, distinct from absence)" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"test suite FAILED"* ]] || return 1
  # Distinct from absence — the abort is NOT a root/prereq message.
  [[ "${output}" != *"test root absent"* ]] || return 1
  [[ "${output}" != *"prerequisite absent"* ]] || return 1
  # The gate DID reach the suite run (proof it is failure, not absence).
  [[ -f "${MARKER}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 11. green suite → the daemon proceeds past the gate (fired on the batch path)
# ---------------------------------------------------------------------------

@test "batch: a green suite lets the daemon proceed (gate fired, no abort)" {
  make_sandbox roots
  make_runner "${WORK}/runner-green.sh" 0
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1
  # Proof the green-suite ran on the batch path.
  [[ -f "${MARKER}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 12. the green-suite fires on batch AND on the unattended single-proposal
#     graduation (machine actor); only the operator approve is exempt
# ---------------------------------------------------------------------------

@test "green-suite fires on batch and the machine-actor single path, exempt for the operator approve" {
  make_sandbox roots
  make_runner "${WORK}/runner.sh" 0

  # Batch path: the gate fires → marker written.
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ -f "${MARKER}" ]] || return 1

  # Single-proposal path under the default machine actor (the cycle's graduation):
  # the gate fires too → marker written.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ -f "${MARKER}" ]] || return 1

  # The same path under the explicit machine token behaves the same.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh" \
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --actor daemon-apply-flip --agents-dir "${AGENTS}"
  [[ "${status}" -ne 16 ]] || return 1
  [[ -f "${MARKER}" ]] || return 1

  # Operator approve (monitor-user): the heavy gate is exempt → marker NOT written.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run_single_operator PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

@test "single: a red suite aborts the machine-actor single path exit 16 before the lock" {
  make_sandbox roots
  printf '%s\n' '# Probe Agent' 'protected line' >"${AGENTS}/probe.md"
  local before after
  before="$(shasum "${AGENTS}/probe.md")"
  make_runner "${WORK}/runner-red.sh" 1
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"test suite FAILED"* ]] || return 1
  [[ -f "${MARKER}" ]] || return 1
  [[ ! -d "${REPORTS}/.apply-lock" ]] || return 1
  after="$(shasum "${AGENTS}/probe.md")"
  [[ "${before}" == "${after}" ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
}

@test "single: an absent suite prerequisite aborts the machine-actor single path exit 16" {
  make_sandbox roots
  run_single PATH="${NOPREREQ}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"prerequisite absent"* ]] || return 1
}

@test "single: the operator approve proceeds past a red suite (runner never shelled)" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_single_operator PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 13. the re-entry sentinel keeps the runner from being shelled (no recursion) —
#     contrasted with the unsentineled batch run that DOES shell it
# ---------------------------------------------------------------------------

@test "sentinel: the green-suite runner is never shelled (bounded, no recurse)" {
  make_sandbox roots
  make_runner "${WORK}/runner.sh" 0

  # Unsentineled batch DOES shell the runner (fails at HEAD: no preflight).
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ -f "${MARKER}" ]] || return 1

  # Sentineled batch skips the whole gate → the runner is never shelled.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh" \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  [[ "${status}" -ne 16 ]] || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 14. flaky suite (red once, green on the retry) → ONE full-suite re-run behind
#     the loud named WARN, the daemon proceeds
# ---------------------------------------------------------------------------

@test "flaky: a red-then-green suite proceeds after ONE green_gate_flaky_retry re-run" {
  make_sandbox roots
  make_counting_runner "${WORK}/runner-flaky.sh" 1
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-flaky.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" == *"green_gate_flaky_retry"* ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1
  # exactly TWO runner invocations (the red first run + the single retry),
  # BOTH carrying the re-entry sentinel export
  [[ "$(wc -l <"${RUNNER_LOG}")" -eq 2 ]] || return 1
  [[ "$(grep -c 'sentinel=1' "${RUNNER_LOG}")" -eq 2 ]] || return 1
}

# ---------------------------------------------------------------------------
# 15. deterministic red → fails BOTH runs → the SAME preflight_fatal, exactly
#     one retry (never N)
# ---------------------------------------------------------------------------

@test "flaky: a deterministic red suite fails both runs → preflight_fatal after one retry" {
  make_sandbox roots
  make_counting_runner "${WORK}/runner-red2.sh" 99
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red2.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"green_gate_flaky_retry"* ]] || return 1
  [[ "${output}" == *"test suite FAILED"* ]] || return 1
  # exactly TWO invocations: first run + ONE retry — the retry is bounded
  [[ "$(wc -l <"${RUNNER_LOG}")" -eq 2 ]] || return 1
}

# ---------------------------------------------------------------------------
# 16. green first run → exactly ONE invocation, no spurious retry, no WARN
# ---------------------------------------------------------------------------

@test "flaky: a green first run fires the runner exactly once (no spurious retry)" {
  make_sandbox roots
  make_counting_runner "${WORK}/runner-green1.sh" 0
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green1.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "${output}" != *"green_gate_flaky_retry"* ]] || return 1
  [[ "$(wc -l <"${RUNNER_LOG}")" -eq 1 ]] || return 1
}

# ---------------------------------------------------------------------------
# 17-20. PERSISTENCE LEG — the abort's third Loud-Fail leg. stderr scrolls past
#     unread on the launchd path, so each abort also lands ONE row in the daily
#     applied-log JSONL sink. These rows are what a doctor check can read after
#     the cycle ends; without them a red gate leaves no durable trace at all.
#     Reverting the sink-definition hoist turns 17/18/20 red (the abort path
#     would call an undefined emit_log, so no row is written).
# ---------------------------------------------------------------------------

# The daily applied-log the daemon appends to under the sandbox reports dir.
applied_log_path() {
  printf '%s/autoagent-applied-%s.jsonl' "${REPORTS}" "$(date -u +%Y-%m-%d)"
}

# Count abort rows in the daily applied log (0 when the log does not exist).
count_abort_rows() {
  local log
  log="$(applied_log_path)"
  [[ -f "${log}" ]] || {
    printf '0\n'
    return 0
  }
  grep -c '"status":"abort"' "${log}" || true
}

@test "persistence: each of the five abort paths writes exactly one abort row with its own clause" {
  local log
  log="$(applied_log_path)"

  # (a) absent test root
  make_sandbox roots
  rmdir "${REAL}/hooks/test"
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
  grep -q '"clause":"test root absent: hooks/test' "${log}" || return 1

  # (b) absent prerequisite tool
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  run_batch PATH="${NOPREREQ}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
  grep -q '"clause":"test-suite prerequisite absent: bats' "${log}" || return 1

  # (c) runner present but not executable
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  printf '%s\n' '#!/usr/bin/env bash' >"${WORK}/runner-noexec.sh"
  chmod -x "${WORK}/runner-noexec.sh"
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-noexec.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
  grep -q 'bats runner not executable' "${log}" || return 1

  # (d) red suite
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
  grep -q '"clause":"test suite FAILED' "${log}" || return 1

  # (e) the runner refused on an unusable toolchain — the suite never ran, so this row
  # must NOT read as the red suite above. It is the row the doctor and the operator get
  # after the cycle ends, which is the whole point of separating the two causes.
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  local reserved
  reserved="$(reserved_toolchain_rc)"
  [[ -n "${reserved}" ]] || return 1
  make_sandbox roots
  make_runner "${WORK}/runner-toolchain.sh" "${reserved}"
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-toolchain.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 1 ]] || return 1
  grep -q '"clause":"test-suite toolchain precondition FAILED' "${log}" || return 1
}

@test "persistence: the abort row is valid JSON carrying the named exit code and the suite runner" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  local log row
  log="$(applied_log_path)"
  row="$(grep '"status":"abort"' "${log}" | tail -n1)"
  [[ -n "${row}" ]] || return 1
  # Parse-and-project through python3 (already a hard dependency of the daemon)
  # so a malformed row fails here rather than silently passing a substring match.
  local fields
  fields="$(printf '%s' "${row}" | python3 -c '
import json, sys
row = json.load(sys.stdin)
print("%s|%s|%s|%s" % (row["status"], row["reason"], row["exit_code"], row["suite_runner"]))
')" || return 1
  [[ "${fields}" == "abort|preflight_fatal|16|${WORK}/runner-red.sh" ]] || return 1
}

@test "persistence: a clean run past the gate writes no abort row" {
  make_sandbox roots
  make_runner "${WORK}/runner-green.sh" 0
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green.sh"
  [[ "${status}" -ne 16 ]] || return 1
  [[ "$(count_abort_rows)" -eq 0 ]] || return 1
}

@test "persistence: an unwritable sink degrades to a loud WARN, never a changed exit code" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  local unwritable="${WORK}/no-write-reports"
  mkdir -p -- "${unwritable}"
  chmod a-w "${unwritable}"
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${unwritable}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh" \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  # The gate's own named exit survives a failed persistence attempt.
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"abort row NOT persisted"* ]] || return 1
  [[ "${output}" == *"test suite FAILED"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 21. the rc VALUE selects the clause — a toolchain refusal and a red suite share
#     exit 16 and must not share a name. The mirror-equality assertion opens the
#     test because the branch is only as good as the number it compares against:
#     a drifted mirror would silently route every toolchain refusal back into the
#     red-suite clause, which is exactly the mislabel this branch removes.
# ---------------------------------------------------------------------------

@test "batch: the reserved runner rc selects the toolchain clause, any other non-zero the red-suite one" {
  local reserved mirrored
  reserved="$(reserved_toolchain_rc)"
  mirrored="$(mirrored_toolchain_rc)"
  [[ -n "${reserved}" ]] || {
    printf 'no TOOLCHAIN_PRECONDITION_RC in %s\n' "${GA}/scripts/run-bats-parallel.sh" >&2
    return 1
  }
  [[ "${mirrored}" == "${reserved}" ]] || {
    printf 'daemon mirrors rc=%s but the runner reserves rc=%s\n' "${mirrored}" "${reserved}" >&2
    return 1
  }

  make_sandbox roots
  make_runner "${WORK}/runner-toolchain.sh" "${reserved}"
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-toolchain.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"toolchain precondition FAILED"* ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1

  # Contrast leg: an ordinary non-zero still reads as a red suite, so the branch
  # discriminates on the reserved VALUE rather than on non-zero-ness.
  make_runner "${WORK}/runner-red.sh" 1
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"test suite FAILED"* ]] || return 1
  [[ "${output}" != *"toolchain precondition FAILED"* ]] || return 1
}

@test "a runner builder refuses a relative dest and writes nothing through its link" {
  # A dest still linked elsewhere would take the heredoc write through to the far end; each
  # builder's delete is what prevents it, so a refused dest has to fail the builder, not skip.
  local builder
  cd -- "${WORK}"
  printf 'real\n' >real-binary
  cp -- real-binary pristine
  for builder in make_runner make_counting_runner; do
    ln -sf -- "${WORK}/real-binary" runner.sh
    run "${builder}" runner.sh 0
    [[ "${status}" -ne 0 && "${output}" == *"refusing a non-absolute delete target"* ]] || {
      echo "${builder}: a relative dest was accepted: rc=${status}: ${output}" >&2
      return 1
    }
    [[ -L runner.sh ]] && cmp -s -- real-binary pristine || {
      echo "${builder}: the linked dest or its target changed" >&2
      return 1
    }
  done
}
