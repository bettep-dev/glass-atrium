#!/usr/bin/env bats
# daemon-apply test-suite PREFLIGHT suite (T1a root presence + T22 green-suite
# gate). Pins that the daemon loud-fails (exit 16) BEFORE the lock rather than
# mutating a harness it cannot verify: the four test roots must be present, and
# on a path that can write with no human watching the suite prerequisites must be
# installed and the suite must exit 0. Closed batch mode selects nothing, so it
# checks the roots only and never shells the suite.
# Escape hatches (AUTOAGENT_ALLOW_UNVERIFIED / --dry-run / the
# AUTOAGENT_PREFLIGHT_ACTIVE re-entry sentinel) are pinned too, as is the split on
# the single-proposal path: the unattended graduation (machine actor) runs the
# green suite, the operator approve (monitor-user) is exempt. Plus the ONE flaky retry (a first suite
# failure re-runs the FULL suite once behind a loud green_gate_flaky_retry WARN;
# a second failure ends in preflight_fatal). A runner that REFUSES on an
# unusable toolchain is classified apart from that red suite by the exit code the
# runner reserves for it, since the rc is the only channel between the two scripts.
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
# the sentinel value it saw) to ${RUNNER_LOG}, exiting $3 (default 1) for the first
# $2 calls and $4 (default 0) after. red_calls=1 simulates a transient flake (red
# once, green on the retry); a large red_calls simulates a deterministic red; 0 is
# always green.
make_counting_runner() {
  local dest="$1" red_calls="$2" first_rc="${3:-1}" later_rc="${4:-0}"
  # never redirect onto an inherited symlink (it truncates the far end)
  if ga_guard_path "${dest}"; then
    rm -f -- "${dest:?}"
  else
    return 1
  fi
  cat >"${dest}" <<EOF
#!/usr/bin/env bash
printf 'call sentinel=%s\n' "\${AUTOAGENT_PREFLIGHT_ACTIVE:-unset}" >>"${RUNNER_LOG}"
[[ "\$(wc -l <"${RUNNER_LOG}")" -gt ${red_calls} ]] || exit ${first_rc}
exit ${later_rc}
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

# assert_single_past_gate / assert_batch_past_gate — the last `run` got through the gate to the end its
# path has here: the single path passes the lock and stops on the masked psql, the batch path stops
# on its closure. Any other end is a run that died on the way.
assert_single_past_gate() {
  [[ "${status}" -eq 3 && "${output}" == *"--proposal-id requires psql"* ]] || {
    echo "expected the exit-3 psql stop past the gate, got rc=${status}: ${output}" >&2
    return 1
  }
}

assert_batch_past_gate() {
  [[ "${status}" -eq 0 && "${output}" == *"batch auto-apply closed"* ]] || {
    echo "expected the exit-0 batch closure past the gate, got rc=${status}: ${output}" >&2
    return 1
  }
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
  assert_batch_past_gate || return 1
  [[ "${output}" == *"UNVERIFIED"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 5. --dry-run exempts the preflight — contrasted with the batch abort
# ---------------------------------------------------------------------------

@test "dry-run: preflight is exempt (batch aborts, dry-run does not)" {
  make_sandbox noroots
  # Batch with the same absent roots DOES abort.
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  # Dry-run over the same absent roots does NOT abort.
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    bash "${SANDBOX_SCRIPT}" --dry-run --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  assert_batch_past_gate || return 1
  [[ "${output}" != *"test root absent"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 6. re-entry sentinel → the whole gate is skipped (contrasted with batch abort)
# ---------------------------------------------------------------------------

@test "sentinel: AUTOAGENT_PREFLIGHT_ACTIVE=1 skips the gate despite absent roots" {
  make_sandbox noroots
  # Without the sentinel the same absent roots abort.
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  # With the sentinel the gate is skipped.
  run env -u AUTOAGENT_ALLOW_UNVERIFIED \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    bash "${SANDBOX_SCRIPT}" --report "${WORK}/report.json" --agents-dir "${AGENTS}"
  assert_batch_past_gate || return 1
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

@test "single: absent bats prerequisite aborts exit 16 naming bats" {
  make_sandbox roots
  run_single PATH="${NOPREREQ}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"prerequisite absent"* ]] || return 1
  [[ "${output}" == *"bats"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 9. missing prerequisite: parallel absent (bats present) → names parallel
# ---------------------------------------------------------------------------

@test "single: absent GNU parallel prerequisite aborts exit 16 naming parallel" {
  make_sandbox roots
  local noparallel="${WORK}/bin-noparallel"
  mirror_path "${noparallel}" psql parallel
  run_single PATH="${noparallel}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"prerequisite absent"* ]] || return 1
  [[ "${output}" == *"parallel"* ]] || return 1
}

# ---------------------------------------------------------------------------
# 10. closed batch mode selects nothing, so no agent file can be written and the
#     suite would guard nothing: a red runner is never shelled, and the run ends
#     exit 0 with the closed line and its one closed row
# ---------------------------------------------------------------------------

# The closed heartbeat, with the gate field a run that verified nothing carries.
CLOSED_ROW='"status":"skip","reason":"zero_eligible","patch_source":"closed","gate":"skipped"'

@test "batch: closed batch mode never shells the suite runner — a red suite leaves exit 0, the closed line and one closed row" {
  make_sandbox roots
  make_counting_runner "${WORK}/runner-closed.sh" 99
  printf '%s\n' '# Probe Agent' 'protected line' >"${AGENTS}/probe.md"
  local before after
  before="$(shasum "${AGENTS}/probe.md")"
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-closed.sh"
  [[ "${status}" -eq 0 ]] || {
    echo "expected exit 0, got ${status}: ${output}" >&2
    return 1
  }
  [[ ! -e "${RUNNER_LOG}" ]] || {
    echo "the suite runner was shelled $(wc -l <"${RUNNER_LOG}") time(s) on a run that selects nothing" >&2
    return 1
  }
  [[ "${output}" == *"[daemon-apply] batch auto-apply closed until live trials — nothing selected, nothing applied"* ]] || return 1
  [[ "${output}" == *"[daemon-apply] zero-eligible post-gate row recorded"* ]] || return 1
  [[ "${output}" != *"green_gate_flaky_retry"* ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1
  # one row, the closed heartbeat, and it does not claim a suite run that never happened
  [[ "$(count_rows "${ABORT_ROW}")" -eq 0 ]] || return 1
  [[ "$(wc -l <"$(applied_log_path)" | tr -d ' ')" -eq 1 ]] || return 1
  [[ "$(count_rows "${CLOSED_ROW}")" -eq 1 ]] || {
    cat -- "$(applied_log_path)" >&2
    return 1
  }
  after="$(shasum "${AGENTS}/probe.md")"
  [[ "${before}" == "${after}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 11. closed batch mode needs no suite prerequisite either: with bats and GNU
#     parallel absent the run still ends exit 0 with its closed row
# ---------------------------------------------------------------------------

@test "batch: closed batch mode ends exit 0 with the suite prerequisites absent" {
  make_sandbox roots
  run_batch PATH="${NOPREREQ}"
  [[ "${status}" -eq 0 ]] || {
    echo "expected exit 0, got ${status}: ${output}" >&2
    return 1
  }
  [[ "${output}" != *"prerequisite absent"* ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 0 ]] || return 1
  [[ "$(count_rows "${CLOSED_ROW}")" -eq 1 ]] || return 1
}

# ---------------------------------------------------------------------------
# 12. the green-suite fires on the unattended single-proposal graduation
#     (machine actor); closed batch mode and the operator approve do not run it
# ---------------------------------------------------------------------------

@test "green-suite fires on the machine-actor single path, not on closed batch mode, exempt for the operator approve" {
  make_sandbox roots
  make_runner "${WORK}/runner.sh" 0

  # Closed batch mode: nothing is selected, so the suite is not run → marker NOT written.
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -f "${MARKER}" ]] || return 1

  # Single-proposal path under the default machine actor (the cycle's graduation):
  # the gate fires → marker written.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  assert_single_past_gate || return 1
  [[ -f "${MARKER}" ]] || return 1

  # The same path under the explicit machine token behaves the same.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh" \
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --actor daemon-apply-flip --agents-dir "${AGENTS}"
  assert_single_past_gate || return 1
  [[ -f "${MARKER}" ]] || return 1

  # Operator approve (monitor-user): the heavy gate is exempt → marker NOT written.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run_single_operator PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  assert_single_past_gate || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

@test "single: the operator approve proceeds past a red suite (runner never shelled)" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_single_operator PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  assert_single_past_gate || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

# Every argv an unattended caller gives the single-proposal path — the bare default actor, the
# explicit machine token, graduation's own call with its two expectations, and the regenerating
# form — reaches the suite before the lock and stops on a red one.
@test "single: every machine-actor invocation runs the suite before the lock and aborts exit 16 on a red one" {
  make_sandbox roots
  printf '%s\n' '# Probe Agent' 'protected line' >"${AGENTS}/probe.md"
  local before after hash row n=0
  before="$(shasum "${AGENTS}/probe.md")"
  hash="$(printf '%064d' 0)"
  local rows=(
    ""
    "--actor daemon-apply-flip"
    "--actor daemon-apply-flip --expect-diff-sha256 ${hash} --expect-text-sha256 ${hash}"
    "--auto-regen"
  )
  local -a extra
  make_counting_runner "${WORK}/runner-red.sh" 99
  for row in "${rows[@]}"; do
    n=$((n + 1))
    extra=()
    [[ -z "${row}" ]] || IFS=' ' read -r -a extra <<<"${row}"
    run env -u AUTOAGENT_ALLOW_UNVERIFIED -u AUTOAGENT_PREFLIGHT_ACTIVE \
      HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
      PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh" \
      bash "${SANDBOX_SCRIPT}" --proposal-id 999 --agents-dir "${AGENTS}" ${extra[@]+"${extra[@]}"}
    [[ "${status}" -eq 16 && "${output}" == *"test suite FAILED"* ]] || {
      echo "argv '${row}': expected the red-suite abort, got rc=${status}: ${output}" >&2
      return 1
    }
    # a red suite is named apart from an absent root or prerequisite
    [[ "${output}" != *"test root absent"* && "${output}" != *"prerequisite absent"* ]] || {
      echo "argv '${row}': the red-suite abort reads as an absence: ${output}" >&2
      return 1
    }
    # two more runner calls — the first run and its one retry — and nothing locked or written behind them
    [[ -f "${RUNNER_LOG}" && "$(wc -l <"${RUNNER_LOG}" | tr -d ' ')" -eq $((2 * n)) ]] || {
      echo "argv '${row}': the suite runner was not shelled twice" >&2
      return 1
    }
    [[ ! -d "${REPORTS}/.apply-lock" ]] || return 1
    after="$(shasum "${AGENTS}/probe.md")"
    [[ "${before}" == "${after}" ]] || return 1
  done
  [[ "$(count_rows "${ABORT_ROW}")" -eq "${#rows[@]}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 12b. the closure and the skipped suite are ONE condition (is_batch_closed): a
#      copy whose predicate answers "open" — the edit a reopening makes — runs
#      the suite on the batch path again with no second change
# ---------------------------------------------------------------------------

# open_batch_mode — rewrite the sandbox copy's closure predicate to answer "open". Fails unless
# exactly one predicate body was rewritten, so a renamed or inlined predicate reddens the row below
# instead of passing it on an unchanged copy.
open_batch_mode() {
  python3 - "${SANDBOX_SCRIPT}" <<'PY'
import sys

path = sys.argv[1]
closed = 'is_batch_closed() {\n    [[ -z "${PROPOSAL_ID}" ]]\n}\n'
with open(path, encoding="utf-8") as fh:
    source = fh.read()
if source.count(closed) != 1:
    sys.exit("open_batch_mode: expected exactly one is_batch_closed body, found %d" % source.count(closed))
with open(path, "w", encoding="utf-8") as fh:
    fh.write(source.replace(closed, "is_batch_closed() {\n    return 1\n}\n"))
PY
}

@test "batch: a reopened batch mode runs the suite again — red aborts exit 16, green reaches the batch source with gate=cleared" {
  make_sandbox roots
  open_batch_mode

  make_counting_runner "${WORK}/runner-red.sh" 99
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 && "${output}" == *"test suite FAILED"* ]] || {
    echo "reopened batch, red suite: rc=${status}: ${output}" >&2
    return 1
  }
  [[ "$(wc -l <"${RUNNER_LOG}" | tr -d ' ')" -eq 2 ]] || return 1
  [[ "${output}" != *"batch auto-apply closed"* ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
  [[ "$(count_rows '"reason":"zero_eligible"')" -eq 0 ]] || return 1

  # green leg: the same log gains exactly one row, the batch source's heartbeat
  make_runner "${WORK}/runner-green.sh" 0
  run_batch PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green.sh"
  [[ "${status}" -eq 0 && "${output}" == *"0 body-auto patches in"* ]] || {
    echo "reopened batch, green suite: rc=${status}: ${output}" >&2
    return 1
  }
  [[ -f "${MARKER}" ]] || return 1
  [[ "${output}" != *"batch auto-apply closed"* ]] || return 1
  [[ "$(wc -l <"$(applied_log_path)" | tr -d ' ')" -eq 2 ]] || return 1
  [[ "$(count_rows '"status":"skip","reason":"zero_eligible","patch_source":"report","gate":"cleared"')" -eq 1 ]] || return 1
}

# ---------------------------------------------------------------------------
# 13. the re-entry sentinel keeps the runner from being shelled (no recursion) —
#     contrasted with the unsentineled machine-actor run that DOES shell it
# ---------------------------------------------------------------------------

@test "sentinel: the green-suite runner is never shelled (bounded, no recurse)" {
  make_sandbox roots
  make_runner "${WORK}/runner.sh" 0

  # Unsentineled machine-actor single run DOES shell the runner.
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh"
  [[ -f "${MARKER}" ]] || return 1

  # The same run sentineled skips the whole gate → the runner is never shelled.
  if ga_guard_path "${MARKER}"; then rm -f -- "${MARKER:?}"; fi
  run env -u AUTOAGENT_ALLOW_UNVERIFIED \
    HOME="${FAKE_HOME}" GA_DATA_ROOT="${FAKE_HOME}/.glass-atrium" AUTOAGENT_REPORTS_DIR="${REPORTS}" \
    PATH="${PSQL_MASKED}" AUTOAGENT_PREFLIGHT_ACTIVE=1 \
    AUTOAGENT_BATS_RUNNER="${WORK}/runner.sh" \
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --agents-dir "${AGENTS}"
  assert_single_past_gate || return 1
  [[ ! -f "${MARKER}" ]] || return 1
}

# ---------------------------------------------------------------------------
# 14. flaky suite (red once, green on the retry) → ONE full-suite re-run behind
#     the loud named WARN, the daemon proceeds
# ---------------------------------------------------------------------------

@test "flaky: a red-then-green suite proceeds after ONE green_gate_flaky_retry re-run" {
  make_sandbox roots
  make_counting_runner "${WORK}/runner-flaky.sh" 1
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-flaky.sh"
  assert_single_past_gate || return 1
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
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red2.sh"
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
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green1.sh"
  assert_single_past_gate || return 1
  [[ "${output}" != *"green_gate_flaky_retry"* ]] || return 1
  [[ "$(wc -l <"${RUNNER_LOG}")" -eq 1 ]] || return 1
}

# The runner's reserved rc says that no suite ran, so it can neither use up the retry nor
# pass, and a suite that ran red stays the reason whatever its second run says.
@test "single: a run without a verdict ends the gate at once, and behind a red run the red one stays the reason" {
  local reserved row name first later calls says never n=0
  reserved="$(reserved_toolchain_rc)"
  [[ -n "${reserved}" ]] || return 1
  make_sandbox roots
  local rows=(
    "no verdict, then green|${reserved}|0|1|no heavy slot|test suite FAILED"
    "no verdict, then red|${reserved}|1|1|no heavy slot|test suite FAILED"
    "red, then no verdict|1|${reserved}|2|test suite FAILED|no heavy slot"
  )
  for row in "${rows[@]}"; do
    n=$((n + 1))
    IFS='|' read -r name first later calls says never <<<"${row}"
    RUNNER_LOG="${WORK}/runner.calls.${n}"
    make_counting_runner "${WORK}/runner-${n}.sh" 1 "${first}" "${later}"
    run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-${n}.sh"
    [[ "${status}" -eq 16 && "${output}" == *"${says}"* && "${output}" != *"${never}"* ]] || {
      echo "${name}: want exit 16 saying '${says}' and not '${never}', got rc=${status}: ${output}" >&2
      return 1
    }
    [[ "$(wc -l <"${RUNNER_LOG}" | tr -d ' ')" -eq "${calls}" ]] || {
      echo "${name}: $(wc -l <"${RUNNER_LOG}") runner calls (want ${calls}): ${output}" >&2
      return 1
    }
    # the retry line counts a failed suite, so it belongs to the red first run alone
    [[ "$(grep -c 'green_gate_flaky_retry' <<<"${output}" || true)" -eq $((calls - 1)) ]] || {
      echo "${name}: wrong count of retry lines: ${output}" >&2
      return 1
    }
    [[ "$(count_rows "${ABORT_ROW}")" -eq "${n}" && "$(tail -n 1 "$(applied_log_path)")" == *'"clause":"'*"${says}"* ]] || {
      echo "${name}: no abort row of its own naming the reason" >&2
      cat -- "$(applied_log_path)" >&2
      return 1
    }
    [[ ! -d "${REPORTS}/.apply-lock" ]] || {
      echo "${name}: the apply lock was taken" >&2
      return 1
    }
  done
}

# ---------------------------------------------------------------------------
# 17-20. PERSISTENCE LEG — the abort's third Loud-Fail leg. stderr scrolls past
#     unread on the launchd path, so each abort also lands ONE row in the daily
#     applied-log JSONL sink. These rows are what a doctor check can read after
#     the cycle ends; without them a red gate leaves no durable trace at all.
# ---------------------------------------------------------------------------

# The daily applied-log the daemon appends to under the sandbox reports dir.
applied_log_path() {
  printf '%s/autoagent-applied-%s.jsonl' "${REPORTS}" "$(date -u +%Y-%m-%d)"
}

ABORT_ROW='"status":"abort"'

# Count rows in the daily applied log matching the grep pattern $1 (0 when the log does not exist).
count_rows() {
  local log
  log="$(applied_log_path)"
  [[ -f "${log}" ]] || {
    printf '0\n'
    return 0
  }
  grep -c -- "$1" "${log}" || true
}

@test "persistence: each of the five abort paths writes exactly one abort row with its own clause" {
  local log
  log="$(applied_log_path)"

  # (a) absent test root
  make_sandbox roots
  rmdir "${REAL}/hooks/test"
  run_batch PATH="${PSQL_MASKED}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
  grep -q '"clause":"test root absent: hooks/test' "${log}" || return 1

  # (b) absent prerequisite tool
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  run_single PATH="${NOPREREQ}"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
  grep -q '"clause":"test-suite prerequisite absent: bats' "${log}" || return 1

  # (c) runner present but not executable
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  printf '%s\n' '#!/usr/bin/env bash' >"${WORK}/runner-noexec.sh"
  chmod -x "${WORK}/runner-noexec.sh"
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-noexec.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
  grep -q 'bats runner not executable' "${log}" || return 1

  # (d) red suite
  if ga_guard_path "${log}"; then rm -f -- "${log:?}"; fi
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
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
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-toolchain.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 1 ]] || return 1
  grep -q '"clause":"test-suite toolchain precondition FAILED' "${log}" || return 1
}

@test "persistence: the abort row is valid JSON carrying the named exit code and the suite runner" {
  make_sandbox roots
  make_runner "${WORK}/runner-red.sh" 1
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
  [[ "${status}" -eq 16 ]] || return 1
  local log row
  log="$(applied_log_path)"
  row="$(grep -- "${ABORT_ROW}" "${log}" | tail -n1)"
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

@test "persistence: a run past the gate writes no abort row" {
  make_sandbox roots
  make_runner "${WORK}/runner-green.sh" 0
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-green.sh"
  assert_single_past_gate || return 1
  [[ "$(count_rows "${ABORT_ROW}")" -eq 0 ]] || return 1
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
    bash "${SANDBOX_SCRIPT}" --proposal-id 999 --agents-dir "${AGENTS}"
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
#     red-suite clause, the mislabel this branch prevents.
# ---------------------------------------------------------------------------

@test "single: the reserved runner rc selects the toolchain clause, any other non-zero the red-suite one" {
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
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-toolchain.sh"
  [[ "${status}" -eq 16 ]] || return 1
  [[ "${output}" == *"toolchain precondition FAILED"* ]] || return 1
  [[ "${output}" != *"test suite FAILED"* ]] || return 1

  # Contrast leg: an ordinary non-zero still reads as a red suite, so the branch
  # discriminates on the reserved VALUE rather than on non-zero-ness.
  make_runner "${WORK}/runner-red.sh" 1
  run_single PATH="${PSQL_MASKED}" AUTOAGENT_BATS_RUNNER="${WORK}/runner-red.sh"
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
